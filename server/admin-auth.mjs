import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { activeProvider, hash, resolveLogin, transaction } from "./account-store.mjs";

const basePath = "/api/admin/oidc";
const frameUrl = "https://id-embed.seeridia.link/api/v1/frame";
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
const user = (id, name) => ({ id, displayName: name || "社区管理员" });
const cookieHeaders = (request) => ({ cookie: request.headers.get("cookie") || "" });

export function adminAuth(
  db,
  settings,
  { cookie, sessionDigest, readLocal, verifySession, removeSession, containsControl },
) {
  const { access, issuer, clientId, adminSubject, enrollOnly, version } = settings;
  // Never share transaction evidence or release diagnostics between concurrent requests.
  const context = new AsyncLocalStorage();
  const active = () => activeProvider(db, "admin", settings);
  const binding = db.prepare(`SELECT l.id,l.account_id,a.public_id,a.display_name
    FROM community_identity_links l JOIN community_accounts a ON l.account_id=a.id
    WHERE l.purpose='admin' AND l.source='authority' AND l.issuer=? AND l.subject=?
    AND l.status='active' AND a.disabled=0`);
  function authorized({ subject, user }) {
    if (enrollOnly || subject !== adminSubject || !active()) return false;
    const row = binding.get(issuer, subject);
    return row && row.public_id === user.id ? row : false;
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
        if (
          !active() ||
          idToken.length > 16384 ||
          subject.length > 255 ||
          containsControl(subject) ||
          (!enrollOnly && subject !== adminSubject)
        )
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
        // Pending popup grants have no local session until the SDK commits pickup.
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
      return transaction(db, () => {
        if (!active() || !store.claimed()) return null;
        const { link, reviewId } = resolveLogin(db, settings, subject, email, Date.now());
        if (reviewId) return { status: "review", reference: reviewId };
        if (!link || enrollOnly) return null;
        const row = binding.get(issuer, subject);
        return row ? user(row.public_id, row.display_name) : null;
      });
    },
    authorize: (session) => Boolean(authorized(session)),
    readSession(request) {
      const digest = sessionDigest(cookieHeaders(request), "admin");
      const row = readLocal(digest, "admin");
      if (!row) return null;
      return {
        issuer,
        clientId,
        subject: adminSubject,
        sessionId: digest,
        loginAttempt: row.login_attempt,
        accessId: row.access_id,
        expiresAt: row.expires,
        user: user(row.public_id, row.display_name),
      };
    },
    createSession({ session }) {
      const token = randomBytes(32).toString("base64url");
      const digest = hash(token);
      const seconds = transaction(db, () => {
        const now = Date.now();
        const link = authorized(session);
        const ttl = Math.floor((session.expiresAt - now) / 1000);
        if (!link || ttl <= 0) throw new Error("Invalid administrator session");
        // Existing triggers also reject revoked admissions and changed account bindings.
        db.prepare(
          "DELETE FROM community_sessions WHERE purpose='admin' AND (expires<=? OR last_active<=?)",
        ).run(now, now - 1800000);
        db.prepare(`INSERT INTO community_sessions
          (digest,account_id,purpose,expires,identity_link_id,provider_version,access_id,last_active,login_attempt)
          VALUES(?,?,'admin',?,?,?,?,?,?)`).run(
          digest,
          link.account_id,
          session.expiresAt,
          link.id,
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

  // Only change where the browser shows the authorization UI. Discovery,
  // issuer verification, the callback and all token traffic stay canonical.
  async function startFrame(request) {
    const url = new URL(request.url);
    const invalid = () =>
      new Response(null, { status: 400, headers: { "cache-control": "no-store" } });
    if (
      request.method !== "POST" ||
      url.search ||
      request.headers.get("origin") !== settings.origin ||
      request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded" ||
      !request.body
    )
      return invalid();

    let body = "";
    for await (const chunk of request.body) {
      if (body.length + chunk.length > 40) return invalid();
      body += Buffer.from(chunk).toString("latin1");
    }
    if (!/^attempt=[0-9a-f]{32}$/.test(body)) return invalid();
    const start = await auth.handle(
      new Request(settings.origin + basePath + "/login", {
        method: "POST",
        headers: {
          ...cookieHeaders(request),
          origin: settings.origin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body,
      }),
    );
    if (start.status !== 303) return start;
    const location = new URL(start.headers.get("location"));
    if (
      location.origin + location.pathname !== issuer + "/oauth2/authorize" ||
      location.searchParams.get("redirect_uri") !== settings.callback
    )
      return invalid();
    if (
      issuer === "https://id.seeridia.top/api/auth" &&
      settings.origin === "https://chemistry-community.seeridia.link"
    ) {
      start.headers.set("location", frameUrl + location.search);
    } else if (location.protocol !== "http:" || location.hostname !== "127.0.0.1") {
      return invalid();
    }
    return start;
  }

  async function handle(request) {
    const route = new URL(request.url).pathname.split("/").at(-1);
    const state = { route, digest: sessionDigest(cookieHeaders(request), "admin") };
    let response = await context.run(state, () =>
      new URL(request.url).pathname === basePath + "/frame"
        ? startFrame(request)
        : auth.handle(request),
    );
    // The load event wakes the parent. Only a browser-bound SDK /complete
    // followed by /session can deliver a review result or establish a session.
    if (
      route === "callback" &&
      request.headers.get("sec-fetch-dest") === "iframe" &&
      response.status === 200
    ) {
      const headers = new Headers(response.headers);
      headers.set(
        "content-security-policy",
        "default-src 'none'; frame-ancestors 'self'; base-uri 'none'; form-action 'none'",
      );
      headers.set("x-frame-options", "SAMEORIGIN");
      response = new Response(
        '<!doctype html><meta charset="utf-8"><title>SEER</title>正在确认登录结果…',
        { headers },
      );
    }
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
