import { randomBytes } from "node:crypto";
import { adminAuth, adminId } from "./admin-auth.mjs";
import * as oidc from "openid-client";
import {
  accountTables,
  activeProvider,
  hash,
  resolveLogin,
  switchProviders,
  transaction,
} from "./account-store.mjs";
import { AccessUnavailable, configureProviders } from "./authority-access.mjs";

export { accountTables };
const random = () => randomBytes(32).toString("base64url");
const minute = 60_000;
export const containsControl = (value) =>
  Array.from(value).some((character) => character < " " || character.charCodeAt(0) === 127);
export function validName(value) {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim().length <= 80 &&
    !containsControl(value)
  );
}

function article(origin, requested) {
  if (
    !requested?.startsWith("/") ||
    requested.startsWith("//") ||
    requested.length > 4000 ||
    requested.includes("\\") ||
    containsControl(requested)
  )
    throw new Error("Invalid article");
  const url = new URL(requested, origin);
  const path = decodeURIComponent(url.pathname);
  if (
    url.origin !== origin ||
    /%(?:25|2f|5c|2e)/i.test(url.pathname) ||
    /^\/(?:api|u|admin|dashboard|internal)(?:[;/]|$)/i.test(path) ||
    path.includes("\\") ||
    containsControl(path)
  )
    throw new Error("Invalid article");
  return url.href;
}

function cookieValue(headers, name) {
  const pairs = (headers.cookie || "").split(/;\s*/).filter((pair) => pair.startsWith(name + "="));
  return pairs.length === 1 ? pairs[0].slice(name.length + 1) : null;
}

export class PendingReview extends Error {
  constructor(id) {
    super("Identity verification required");
    this.reference = id;
  }
}

export class LoginDenied extends Error {}

const rejectedClaims = new Set([
  "OAUTH_JWT_CLAIM_COMPARISON_FAILED",
  "OAUTH_JWT_TIMESTAMP_CHECK_FAILED",
  "OAUTH_JSON_ATTRIBUTE_COMPARISON_FAILED",
]);

function providerFailure(error) {
  if (
    (error instanceof oidc.ClientError && rejectedClaims.has(error.code)) ||
    (error instanceof oidc.ResponseBodyError && error.error === "invalid_grant") ||
    (error instanceof oidc.WWWAuthenticateChallengeError && error.status === 401)
  )
    return new LoginDenied("Identity verification failed");
  if (
    error instanceof oidc.ClientError ||
    error instanceof oidc.ResponseBodyError ||
    error instanceof oidc.WWWAuthenticateChallengeError
  )
    return new AccessUnavailable();
  return error;
}

async function redeem(settings, query, flow) {
  const config = await settings.config();
  const callback = new URL(settings.callback);
  callback.search = query.toString();
  const tokens = await oidc.authorizationCodeGrant(config, callback, {
    pkceCodeVerifier: flow.verifier,
    expectedNonce: flow.nonce,
    expectedState: flow.state,
    idTokenExpected: true,
  });
  const claims = tokens.claims();
  if (
    !tokens.id_token ||
    tokens.id_token.length > 16384 ||
    typeof claims?.sub !== "string" ||
    !claims.sub ||
    claims.sub.length > 255 ||
    containsControl(claims.sub) ||
    claims.iss !== settings.issuer ||
    claims.aud !== settings.clientId ||
    (claims.azp !== undefined && claims.azp !== settings.clientId) ||
    (settings.mode === "authority" && (typeof claims.sid !== "string" || !claims.sid)) ||
    (settings.purpose === "admin" && claims.sub !== settings.adminSubject)
  )
    throw new LoginDenied("Account denied");
  const info = await oidc.fetchUserInfo(config, tokens.access_token, claims.sub);
  if (
    info.sub !== claims.sub ||
    info.email_verified !== true ||
    typeof info.email !== "string" ||
    info.email.length > 254 ||
    containsControl(info.email) ||
    !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(info.email) ||
    (claims.email !== undefined && claims.email !== info.email) ||
    (claims.email_verified !== undefined && claims.email_verified !== true)
  )
    throw new LoginDenied("Verified email required");
  const admission = await settings.access?.exchange(tokens.id_token);
  if (settings.access && !admission) throw new LoginDenied("Admission denied");
  return { subject: claims.sub, email: info.email, admission };
}

export function accounts(db, env = process.env) {
  return activateAccounts(db, configureProviders(env));
}

export function activateAccounts(db, providers) {
  accountTables(db);
  switchProviders(db, providers);

  const cookieName = (purpose, name) =>
    (providers[purpose]?.origin.startsWith("https:") ? "__Host-" : "") + "cc_" + name;
  function cookie(purpose, name, value, seconds) {
    return (
      cookieName(purpose, name) +
      "=" +
      value +
      "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" +
      seconds +
      (providers[purpose].origin.startsWith("https:") ? "; Secure" : "")
    );
  }
  function sessionDigest(headers, purpose) {
    const token = cookieValue(headers, cookieName(purpose, purpose));
    return token ? hash(token) : null;
  }

  const selectSession = db.prepare(`SELECT a.id,a.public_id,a.email,a.display_name,
    s.access_id,s.failed_check,s.identity_link_id,s.login_attempt,s.expires
    FROM community_sessions s JOIN community_accounts a ON a.id=s.account_id
    JOIN community_identity_links l ON l.id=s.identity_link_id AND l.account_id=s.account_id AND l.purpose=s.purpose
    JOIN community_providers p ON p.purpose=s.purpose AND p.version=s.provider_version
    WHERE s.digest=? AND s.purpose=? AND s.provider_version=? AND s.expires>?
    AND s.admin_subject IS NULL AND a.disabled=0 AND l.status='active' AND l.issuer=? AND l.source=?
    AND ((l.source='authority')=(s.access_id IS NOT NULL))
    AND (s.purpose='reader' OR (l.subject=? AND s.last_active>?))`);

  // Authority admin sessions are independent of community_accounts. The selected
  // provider version pins the issuer and client, even across a deployment.
  const selectAdmin = db.prepare(`SELECT s.account_id AS id,s.account_id AS public_id,
    s.admin_subject,s.access_id,s.failed_check,s.login_attempt,s.expires
    FROM community_sessions s JOIN community_providers p
      ON p.purpose=s.purpose AND p.version=s.provider_version
    WHERE s.digest=? AND s.purpose='admin' AND s.provider_version=? AND s.expires>?
      AND s.last_active>? AND s.admin_subject IS NOT NULL
      AND s.access_id IS NOT NULL AND s.identity_link_id IS NULL`);

  function readLocal(digest, purpose) {
    const settings = providers[purpose];
    if (!settings || !digest) return null;
    if (purpose === "admin" && settings.mode === "authority") {
      const now = Date.now();
      const row = selectAdmin.get(digest, settings.version, now, now - 30 * minute);
      return row && row.id === adminId(settings, row.admin_subject) ? row : null;
    }
    return selectSession.get(
      digest,
      purpose,
      settings.version,
      Date.now(),
      settings.issuer,
      settings.mode,
      settings.adminSubject,
      Date.now() - 30 * minute,
    );
  }

  async function verifySession(digest, purpose) {
    const settings = providers[purpose];
    const read = () => readLocal(digest, purpose);
    const session = read();
    if (!session) return null;
    if (settings.access) {
      // Even ordinary reads recheck. A late 200 must not resurrect a session
      // deleted by logout/revocation, or undo a more recent failed check.
      const sequence = db
        .prepare(`UPDATE community_sessions SET check_no=check_no+1
        WHERE digest=? AND access_id=? RETURNING check_no`)
        .get(digest, session.access_id);
      if (!sequence) return null;
      let allowed;
      try {
        allowed = await settings.access.check(session.access_id);
      } catch {
        db.prepare(
          "UPDATE community_sessions SET failed_check=max(failed_check,?) WHERE digest=?",
        ).run(sequence.check_no, digest);
        throw new AccessUnavailable();
      }
      if (!allowed) {
        db.prepare("DELETE FROM community_sessions WHERE digest=? AND access_id=?").run(
          digest,
          session.access_id,
        );
        return null;
      }
      db.prepare(
        "UPDATE community_sessions SET expires=min(expires,?) WHERE digest=? AND access_id=?",
      ).run(allowed.expires, digest, session.access_id);
      const latest = read();
      if (
        !latest ||
        latest.access_id !== session.access_id ||
        latest.identity_link_id !== session.identity_link_id ||
        latest.id !== session.id
      )
        return null;
      if (latest.failed_check > sequence.check_no) throw new AccessUnavailable();
      return latest;
    }
    return session;
  }

  async function current(headers, purpose = "reader") {
    const user = await verifySession(sessionDigest(headers, purpose), purpose);
    return (
      user && {
        id: user.id,
        public_id: user.public_id,
        display_name: user.display_name,
        email: user.email,
      }
    );
  }

  function markAdminAction(headers) {
    const now = Date.now();
    db.prepare(`UPDATE community_sessions SET last_active=?
      WHERE digest=? AND purpose='admin' AND expires>? AND last_active>?`).run(
      now,
      sessionDigest(headers, "admin"),
      now,
      now - 30 * minute,
    );
  }

  const adminSdk = providers.admin?.createAdminAuth
    ? adminAuth(db, providers.admin, {
        cookie,
        sessionDigest,
        readLocal,
        verifySession,
        removeSession,
        containsControl,
      })
    : null;

  async function start(purpose, requested) {
    if (purpose === "admin" && adminSdk) throw new LoginDenied("Use administrator SDK");
    const settings = providers[purpose];
    const destination =
      purpose === "reader" ? article(settings.origin, requested) : settings.origin + "/";
    const config = await settings.config();
    const state = oidc.randomState(),
      nonce = oidc.randomNonce(),
      verifier = oidc.randomPKCECodeVerifier();
    const proof = random();
    const location = oidc.buildAuthorizationUrl(config, {
      scope: "openid profile email",
      response_type: "code",
      redirect_uri: settings.callback,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    }).href;
    const now = Date.now();
    if (!activeProvider(db, purpose, settings)) throw new Error("Client changed");
    db.prepare("DELETE FROM community_logins WHERE expires<=?").run(now);
    db.prepare(
      "DELETE FROM community_sessions WHERE expires<=? OR (purpose='admin' AND last_active<=?)",
    ).run(now, now - 30 * minute);
    db.prepare(`INSERT INTO community_logins
      (state,browser_hash,purpose,verifier,nonce,return_to,expires,client_id,provider_version)
      VALUES(?,?,?,?,?,?,?,?,?)`).run(
      state,
      hash(proof),
      purpose,
      verifier,
      nonce,
      destination,
      now + 10 * minute,
      settings.clientId,
      settings.version,
    );
    return { location, cookies: [cookie(purpose, "flow_" + state, proof, 600)] };
  }

  function removeSession(headers, purpose) {
    return db
      .prepare(`DELETE FROM community_sessions WHERE digest=? AND purpose=?
       AND provider_version=? RETURNING access_id`)
      .get(sessionDigest(headers, purpose), purpose, providers[purpose].version)?.access_id;
  }

  async function logout(headers, purpose) {
    if (purpose === "admin" && adminSdk) {
      const { origin } = providers.admin;
      const result = await adminSdk.handle(
        new Request(origin + adminSdk.basePath + "/logout", {
          method: "POST",
          headers: {
            origin,
            cookie: headers.cookie || "",
            "content-type": "application/x-www-form-urlencoded",
          },
        }),
      );
      if (!result.ok) throw new AccessUnavailable();
      return {
        cookies: result.headers.getSetCookie(),
        unconfirmed: result.headers.has("X-Community-Release"),
      };
    }
    const cookies = [];
    const prefix = cookieName(purpose, "flow_");
    const accessId = transaction(db, () => {
      const cancel = db.prepare(
        "DELETE FROM community_logins WHERE purpose=? AND state=? AND browser_hash=?",
      );
      // Each tab has its own proof. Do not cancel another device or purpose.
      for (const pair of (headers.cookie || "").split(/;\s*/)) {
        if (!pair.startsWith(prefix)) continue;
        const match = /^([\w-]{30,128})=([\w-]{43})$/.exec(pair.slice(prefix.length));
        if (match && cancel.run(purpose, match[1], hash(match[2])).changes)
          cookies.push(cookie(purpose, "flow_" + match[1], "", 0));
      }
      return removeSession(headers, purpose);
    });
    cookies.push(cookie(purpose, purpose, "", 0));
    const confirmed = await providers[purpose].access?.release(accessId);
    return { cookies, unconfirmed: confirmed === false };
  }

  async function finish(purpose, query, headers) {
    if (purpose === "admin" && adminSdk) throw new LoginDenied("Use administrator SDK");
    const settings = providers[purpose];
    const state = query.get("state") || "";
    if (!/^[\w-]{30,128}$/.test(state) || query.getAll("state").length !== 1)
      throw new LoginDenied("Invalid state");
    const name = "flow_" + state;
    const proof = cookieValue(headers, cookieName(purpose, name));
    const flow =
      proof &&
      db
        .prepare(`UPDATE community_logins SET claimed=1 WHERE state=? AND browser_hash=? AND claimed=0
      AND purpose=? AND expires>? AND client_id=? AND provider_version=? RETURNING *`)
        .get(state, hash(proof), purpose, Date.now(), settings.clientId, settings.version);
    if (!flow || !activeProvider(db, purpose, settings)) throw new LoginDenied("Expired login");
    const cookies = [cookie(purpose, name, "", 0)];
    const consume = () =>
      db
        .prepare(
          `DELETE FROM community_logins WHERE state=? AND purpose=? AND browser_hash=? AND claimed=1
           RETURNING expires,client_id,provider_version`,
        )
        .get(state, purpose, flow.browser_hash);
    const token = random();
    let result, admission;
    try {
      if (query.get("error") === "access_denied" && !query.has("code")) {
        consume();
        return { location: flow.return_to, cookies, cancelled: true };
      }
      if (query.has("error") || query.getAll("code").length !== 1)
        throw new LoginDenied("Invalid callback");
      const identity = await redeem(settings, query, flow).catch((error) => {
        throw providerFailure(error);
      });
      admission = identity.admission;
      result = transaction(db, () => {
        const now = Date.now();
        const deadline = now + (purpose === "admin" ? 4 * 60 * minute : 7 * 86400_000);
        const expires = Math.min(deadline, admission?.expires ?? deadline);
        const claim = consume();
        if (
          !claim ||
          claim.client_id !== settings.clientId ||
          claim.provider_version !== settings.version ||
          claim.expires <= now ||
          !activeProvider(db, purpose, settings) ||
          flow.expires <= now ||
          expires <= now
        )
          throw new LoginDenied("Expired login");
        const { link, reviewId } = resolveLogin(
          db,
          settings,
          identity.subject,
          identity.email,
          now,
        );
        if (!link) return { reviewId };
        const previous = removeSession(headers, purpose);
        db.prepare(`INSERT INTO community_sessions
          (digest,account_id,purpose,expires,identity_link_id,provider_version,access_id,last_active)
          VALUES(?,?,?,?,?,?,?,?)`).run(
          hash(token),
          link.account_id,
          purpose,
          expires,
          link.id,
          settings.version,
          admission?.accessId ?? null,
          now,
        );
        return { previous, expires };
      });
      if (result.reviewId) throw new PendingReview(result.reviewId);
      if (!result.expires) throw new LoginDenied("Account denied");
    } catch (error) {
      // A rollback restores the claim. Retire it even on an unknown exchange outcome.
      try {
        consume();
      } finally {
        await settings.access?.release(admission?.accessId);
      }
      throw error;
    }
    await settings.access?.release(result.previous);
    cookies.push(
      cookie(
        purpose,
        purpose,
        token,
        Math.max(0, Math.floor((result.expires - Date.now()) / 1000)),
      ),
    );
    return { location: flow.return_to, cookies };
  }

  // The editor forwards the reader cookie only for editor-identity. Its existing
  // contract round-trips email, but only accountId enters the submission digest.
  // Use a single-use, non-deliverable alias to correlate the exact session even
  // with concurrent devices, without forwarding a reader's private address.
  async function submissionIdentity(headers) {
    const user = await current(headers);
    if (user?.display_name) {
      const digest = sessionDigest(headers, "reader");
      db.prepare("DELETE FROM community_submission_checks WHERE expires<=?").run(Date.now());
      const alias = randomBytes(24).toString("hex") + "@submission.invalid";
      db.prepare("INSERT INTO community_submission_checks(id,digest,expires) VALUES(?,?,?)").run(
        hash(alias),
        digest,
        Date.now() + minute,
      );
      return { ...user, email: alias };
    }
    return user;
  }

  async function confirmSubmission(contributor) {
    if (!providers.reader)
      return (
        !contributor?.accountId &&
        !db.prepare("SELECT 1 FROM community_identity_links WHERE purpose='reader' LIMIT 1").get()
      );
    if (
      typeof contributor?.accountId !== "string" ||
      typeof contributor.email !== "string" ||
      !/^[a-f0-9]{48}@submission\.invalid$/.test(contributor.email)
    )
      return false;
    const check = db
      .prepare("DELETE FROM community_submission_checks WHERE id=? AND expires>? RETURNING *")
      .get(hash(contributor.email), Date.now());
    if (!check) return false;
    const user = await verifySession(check.digest, "reader");
    return Boolean(
      user &&
      check.expires > Date.now() &&
      user.id === contributor.accountId &&
      user.display_name === contributor.name,
    );
  }

  return {
    providers,
    current,
    start,
    adminSdk,
    finish,
    logout,
    markAdminAction,
    submissionIdentity,
    confirmSubmission,
  };
}
