import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import * as oidc from "openid-client";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const minute = 60_000;

export function accountTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS community_accounts (
      id TEXT PRIMARY KEY, public_id TEXT NOT NULL UNIQUE, issuer TEXT NOT NULL, subject TEXT NOT NULL,
      email TEXT NOT NULL, display_name TEXT, disabled INTEGER NOT NULL DEFAULT 0, UNIQUE(issuer, subject)
    );
    CREATE TABLE IF NOT EXISTS community_sessions (
      digest TEXT PRIMARY KEY, account_id TEXT NOT NULL, purpose TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS community_session_owner ON community_sessions(account_id);
    CREATE TABLE IF NOT EXISTS community_logins (
      state TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, purpose TEXT NOT NULL,
      verifier TEXT NOT NULL, nonce TEXT NOT NULL, return_to TEXT NOT NULL, expires INTEGER NOT NULL
    );
  `);
}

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

function httpsUrl(input, production) {
  const url = new URL(input);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !(url.protocol === "https:" || (!production && local && url.protocol === "http:"))
  )
    throw new Error("Use an HTTPS URL for community OIDC");
  return url;
}

function provider(env, purpose) {
  const prefix = purpose === "admin" ? "ADMIN_OIDC_" : "COMMUNITY_OIDC_";
  const issuer = env[prefix + "ISSUER"];
  if (
    !issuer &&
    !env[prefix + "CLIENT_ID"] &&
    !env[prefix + "CLIENT_SECRET"] &&
    !env[prefix + "CLIENT_SECRET_FILE"]
  )
    return null;
  const production = env.NODE_ENV === "production";
  const server = httpsUrl(issuer, production);
  const origin = httpsUrl(
    env[purpose === "admin" ? "COMMUNITY_ADMIN_ORIGIN" : "COMMUNITY_SITE_ORIGIN"],
    production,
  ).origin;
  const clientId = env[prefix + "CLIENT_ID"];
  const file = env[prefix + "CLIENT_SECRET_FILE"];
  const secret = file ? readFileSync(file, "utf8").trim() : env[prefix + "CLIENT_SECRET"];
  if (!clientId || !secret || (purpose === "admin" && !env.ADMIN_OIDC_SUB))
    throw new Error("Incomplete " + prefix + " configuration");
  const callback =
    origin + (purpose === "admin" ? "/api/admin/oidc/callback" : "/api/account/oidc/callback");
  const execute = [oidc.enableNonRepudiationChecks];
  if (server.protocol === "http:") execute.push(oidc.allowInsecureRequests);
  let configuration;
  return {
    origin,
    callback,
    issuer: server.href,
    adminSubject: purpose === "admin" ? env.ADMIN_OIDC_SUB : null,
    config() {
      configuration ??= oidc
        .discovery(server, clientId, secret, undefined, { execute, timeout: 8 })
        .catch((error) => {
          configuration = undefined;
          throw error;
        });
      return configuration;
    },
  };
}

function cookieValue(headers, name) {
  return (headers.cookie || "")
    .split(/;\s*/)
    .find((pair) => pair.startsWith(name + "="))
    ?.slice(name.length + 1);
}

export function accounts(db, env = process.env) {
  accountTables(db);
  const providers = { reader: provider(env, "reader"), admin: provider(env, "admin") };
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
  function current(headers, purpose = "reader") {
    const token = cookieValue(headers, cookieName(purpose, purpose));
    if (!providers[purpose] || !token) return null;
    const user = db
      .prepare(`SELECT a.* FROM community_sessions s JOIN community_accounts a ON a.id=s.account_id
      WHERE s.digest=? AND s.purpose=? AND s.expires>? AND a.disabled=0`)
      .get(hash(token), purpose, Date.now());
    if (
      purpose === "admin" &&
      (user?.subject !== providers.admin.adminSubject || user?.issuer !== providers.admin.issuer)
    )
      return null;
    return user ?? null;
  }
  function logout(headers, purpose) {
    const token = cookieValue(headers, cookieName(purpose, purpose));
    if (token)
      db.prepare("DELETE FROM community_sessions WHERE digest=? AND purpose=?").run(
        hash(token),
        purpose,
      );
    return cookie(purpose, purpose, "", 0);
  }

  async function start(purpose, requested) {
    const settings = providers[purpose];
    let dest = new URL("/", settings.origin);
    if (purpose === "reader") {
      if (!requested || !requested.startsWith("/") || requested.length > 4000)
        throw new Error("Invalid article");
      dest = new URL(requested, settings.origin);
      if (dest.origin !== settings.origin || /^\/(?:api|u)(?:\/|$)/.test(dest.pathname))
        throw new Error("Invalid article");
    }
    const config = await settings.config();
    const state = oidc.randomState(),
      nonce = oidc.randomNonce(),
      verifier = oidc.randomPKCECodeVerifier();
    const proof = random();
    const now = Date.now();
    db.prepare("DELETE FROM community_logins WHERE expires<=?").run(now);
    db.prepare("DELETE FROM community_sessions WHERE expires<=?").run(now);
    db.prepare("INSERT INTO community_logins VALUES(?,?,?,?,?,?,?)").run(
      state,
      hash(proof),
      purpose,
      verifier,
      nonce,
      dest.href,
      now + 10 * minute,
    );
    const location = oidc.buildAuthorizationUrl(config, {
      scope: "openid profile email",
      response_type: "code",
      redirect_uri: settings.callback,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
    }).href;
    return { location, cookies: [cookie(purpose, "flow_" + state, proof, 600)] };
  }

  async function finish(purpose, query, headers) {
    const settings = providers[purpose];
    const state = query.get("state") || "";
    if (!/^[\w-]{30,128}$/.test(state)) throw new Error("Invalid state");
    const name = "flow_" + state;
    const proof = cookieValue(headers, cookieName(purpose, name));
    const flow =
      proof &&
      db
        .prepare(`DELETE FROM community_logins WHERE state=? AND browser_hash=?
      AND purpose=? AND expires>? RETURNING *`)
        .get(state, hash(proof), purpose, Date.now());
    if (!flow) throw new Error("Expired login");
    const cookies = [cookie(purpose, name, "", 0)];
    if (query.get("error") === "access_denied") return { location: flow.return_to, cookies };
    const config = await settings.config();
    const callback = new URL(settings.callback);
    callback.search = query.toString();
    const tokens = await oidc.authorizationCodeGrant(config, callback, {
      pkceCodeVerifier: flow.verifier,
      expectedNonce: flow.nonce,
      expectedState: state,
      idTokenExpected: true,
    });
    const claims = tokens.claims();
    if (
      !claims?.sub ||
      claims.iss !== settings.issuer ||
      (purpose === "admin" && claims.sub !== settings.adminSubject)
    )
      throw new Error("Account denied");
    let email = claims.email,
      verified = claims.email_verified;
    if (typeof email !== "string" || typeof verified !== "boolean") {
      const info = await oidc.fetchUserInfo(config, tokens.access_token, claims.sub);
      email = info.email;
      verified = info.email_verified;
    }
    if (
      verified !== true ||
      typeof email !== "string" ||
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    )
      throw new Error("Verified email required");
    const user = db
      .prepare(`INSERT INTO community_accounts(id, public_id, issuer, subject, email) VALUES(?,?,?,?,?)
      ON CONFLICT(issuer,subject) DO UPDATE SET email=excluded.email RETURNING id,disabled`)
      .get(randomUUID(), randomUUID(), claims.iss, claims.sub, email);
    if (user.disabled) throw new Error("Account disabled");
    const token = random();
    const lifetime = purpose === "admin" ? 12 * 3600 : 7 * 86400;
    logout(headers, purpose);
    db.prepare("INSERT INTO community_sessions VALUES(?,?,?,?)").run(
      hash(token),
      user.id,
      purpose,
      Date.now() + lifetime * 1000,
    );
    cookies.push(cookie(purpose, purpose, token, lifetime));
    return { location: flow.return_to, cookies };
  }
  return { providers, current, start, finish, logout };
}
