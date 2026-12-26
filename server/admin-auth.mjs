import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { activeProvider, hash, transaction } from "./account-store.mjs";

const basePath = "/api/admin/oidc";
const maxAge = 4 * 3600_000;

// SDK callbacks, cancellation, completion and logout may land on different workers.
// Keep only the SDK's opaque, expiring state. A rotated provider cannot finish old flows.
function loginStore(db, settings, context) {
  const { version } = settings;
  const get = db.prepare(
    "SELECT value FROM community_sdk_logins WHERE key=? AND provider_version=? AND expires>?",
  );
  const current = (key) => get.get(key, version, Date.now())?.value ?? null;
  const purge = db.prepare("DELETE FROM community_sdk_logins WHERE expires<=?");
  const remove = db.prepare(
    "DELETE FROM community_sdk_logins WHERE key=? AND provider_version=? RETURNING session_digest",
  );
  const put = db.prepare(
    "INSERT OR REPLACE INTO community_sdk_logins(key,value,expires,provider_version,session_digest) VALUES (?,?,?,?,?)",
  );
  const revoke = db.prepare(
    "DELETE FROM community_sessions WHERE digest=? AND provider_version=? AND purpose='admin' RETURNING access_id",
  );

  // The SDK validates both browser proof and attempt. Only the matching, unchanged
  // receipt can revoke a just-committed session before its Set-Cookie arrives.
  function retire(key, state) {
    const digest = remove.get(key, version)?.session_digest;
    if (digest) state.release = revoke.get(digest, version)?.access_id;
  }
  return {
    persistent: true,
    read(key) {
      const value = current(key);
      context.getStore().observed = { key, value };
      return value;
    },
    claimed() {
      const claim = context.getStore().claim;
      return claim && claim.value === current(claim.key);
    },
    cancelCommitted(state) {
      return transaction(db, () => {
        const { key, value } = state.observed;
        if (!value || current(key) !== value) return false;
        retire(key, state);
        return true;
      });
    },
    compareAndSet(key, expected, value, expiresAt) {
      return transaction(db, () => {
        if (!activeProvider(db, "admin", settings)) throw new Error("Inactive admin provider");
        purge.run(Date.now());
        if (current(key) !== expected) return false;
        const state = context.getStore();
        if (value === null) retire(key, state);
        else {
          put.run(key, value, expiresAt, version, state.issued ?? null);
          if (state.route === "callback") state.claim = { key, value };
        }
        return true;
      });
    },
  };
}

const grant = (result) => result && { accessId: result.accessId, expiresAt: result.expires };
// No reader profile, email or local administrator record is needed for a grant.
export function adminId({ issuer, clientId }, subject) {
  return "admin-" + hash(JSON.stringify([issuer, clientId, subject]));
}
const user = (id) => ({ id, displayName: "社区管理员" });
const cookieHeaders = (request) => ({ cookie: request.headers.get("cookie") || "" });

export function adminAuth(
  db,
  settings,
  { cookie, sessionDigest, readLocal, verifySession, removeSession, containsControl },
) {
  const { access, issuer, clientId, version } = settings;
  // Never share transaction evidence or release diagnostics between concurrent requests.
  const context = new AsyncLocalStorage();
  const active = () => activeProvider(db, "admin", settings);
  function authorized({ subject, user }) {
    return Boolean(subject && user.id === adminId(settings, subject) && active());
  }

  const store = loginStore(db, settings, context);
  const auth = settings.createAdminAuth({
    basePath,
    scopes: ["profile", "email"],
    store,
    sessionTtlMs: maxAge,
    admission: {
      async exchange({ idToken, subject }) {
        // The SDK has already verified the signature, issuer, nonce, audience and UserInfo.
        // Retain the community's stricter single-audience, sid and verified email rules.
        if (!active() || idToken.length > 16384 || subject.length > 255 || containsControl(subject))
          return null;
        const claims = JSON.parse(Buffer.from(idToken.split(".")[1], "base64url").toString());
        if (
          claims.aud !== clientId ||
          typeof claims.sid !== "string" ||
          !claims.sid ||
          (claims.email_verified !== undefined && claims.email_verified !== true)
        )
          return null;
        context.getStore().email = claims.email;
        return grant(await access.exchange(idToken));
      },
      async check({ accessId }) {
        const state = context.getStore();
        // Existing sessions share the entries API's ordering of concurrent checks.
        // Pending grants have no local session until the SDK commits pickup.
        if (state.route !== "session") return grant(await access.check(accessId));
        const session = await verifySession(state.digest, "admin");
        return session && session.access_id === accessId
          ? { accessId, expiresAt: session.expires }
          : null;
      },
      async release({ accessId }) {
        if ((await access.release(accessId)) === false) context.getStore().unconfirmed = true;
      },
    },
    resolveUser({ subject, user: profile }) {
      const { email } = profile;
      const claimed = context.getStore().email;
      if (
        typeof email !== "string" ||
        email.length > 254 ||
        containsControl(email) ||
        !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        (claimed !== undefined && claimed !== email)
      )
        return null;
      if (!active() || !store.claimed()) return null;
      return user(adminId(settings, subject));
    },
    authorize: authorized,
    readSession(request) {
      const digest = sessionDigest(cookieHeaders(request), "admin");
      const row = readLocal(digest, "admin");
      if (!row) return null;
      return {
        issuer,
        clientId,
        subject: row.admin_subject,
        sessionId: digest,
        loginAttempt: row.login_attempt,
        accessId: row.access_id,
        expiresAt: row.expires,
        user: user(row.public_id),
      };
    },
    createSession({ session }) {
      const token = randomBytes(32).toString("base64url");
      const digest = hash(token);
      const seconds = transaction(db, () => {
        const now = Date.now();
        const ttl = Math.floor((session.expiresAt - now) / 1000);
        if (!session.accessId || !authorized(session) || ttl <= 0)
          throw new Error("Invalid administrator session");
        // The revocation trigger also covers a notice received before pickup.
        db.prepare(
          "DELETE FROM community_sessions WHERE purpose='admin' AND (expires<=? OR last_active<=?)",
        ).run(now, now - 1800000);
        db.prepare(`INSERT INTO community_sessions
          (digest,account_id,purpose,expires,admin_subject,provider_version,access_id,last_active,login_attempt)
          VALUES(?,?,'admin',?,?,?,?,?,?)`).run(
          digest,
          session.user.id,
          session.expiresAt,
          session.subject,
          version,
          session.accessId,
          now,
          session.loginAttempt ?? null,
        );
        return ttl;
      });
      context.getStore().issued = digest;
      return {
        setCookie: cookie("admin", "admin", token, seconds),
        discard: () =>
          db
            .prepare("DELETE FROM community_sessions WHERE digest=? AND purpose='admin'")
            .run(digest),
      };
    },
    async destroySession({ request, session }) {
      const removed = removeSession(cookieHeaders(request), "admin");
      // An expired or idle session is invisible to readSession. The SDK releases live ones.
      if (removed && removed !== session?.accessId && (await access.release(removed)) === false)
        context.getStore().unconfirmed = true;
      return cookie("admin", "admin", "", 0);
    },
  });

  async function handle(request) {
    const route = new URL(request.url).pathname.split("/").at(-1);
    const state = { route, digest: sessionDigest(cookieHeaders(request), "admin") };
    let response = await context.run(state, () => auth.handle(request));
    if (
      route === "cancel" &&
      response.status === 409 &&
      state.observed &&
      (await response.clone().json()).error === "already_committed" &&
      store.cancelCommitted(state)
    ) {
      const headers = new Headers(response.headers);
      headers.delete("content-type");
      response = new Response(null, { status: 204, headers });
    }
    if (state.release && (await access.release(state.release)) === false) state.unconfirmed = true;
    if (state.unconfirmed) response.headers.set("X-Community-Release", "unconfirmed");
    return response;
  }
  return { handle, basePath };
}
