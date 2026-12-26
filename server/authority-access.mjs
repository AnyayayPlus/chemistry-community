import { createAuth } from "@seeridia/authority-server/node";
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import * as oidc from "openid-client";
import { hash } from "./account-store.mjs";
import { accessTransport, hasAccessTLS } from "./access-transport.mjs";

export class AccessUnavailable extends Error {
  constructor() {
    super("Admission service unavailable");
  }
}

export function readSetting(env, name) {
  const file = env[name + "_FILE"];
  if (file && env[name]) throw new Error("Ambiguous " + name + " configuration");
  if (!file) return env[name];
  try {
    return readFileSync(file, "utf8").trim();
  } catch {
    throw new Error("Cannot load " + name);
  }
}

export function checkedUrl(value, production) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error("Invalid community URL");
  }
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

export function checkedOrigin(value, production) {
  const url = checkedUrl(value, production);
  if (url.pathname !== "/") throw new Error("Expected a community origin");
  return url.origin;
}

function accessClient(send, purpose) {
  const releases = { confirmed: 0, retried: 0, unconfirmed: 0 };
  async function post(action, body) {
    try {
      const response = await send(action, body);
      if (action === "notices" && body.action === "ack" && response.status === 204) return;
      if (action === "notices" && body.action === "claim" && response.status === 200)
        return response.json();
      if (
        action !== "notices" &&
        (response.status === 403 || (action === "exchange" && response.status === 409))
      ) {
        return null;
      }
      if (response.status !== (action === "exchange" ? 201 : 200) || action === "notices")
        throw new AccessUnavailable();
      const result = response.json();
      const { accessId, expiresAt, maxAgeSeconds } = result;
      const expires = Date.parse(expiresAt);
      if (
        Object.keys(result).length !== 3 ||
        typeof accessId !== "string" ||
        !/^acc_[\w-]{8,96}$/.test(accessId) ||
        (action === "check" && body.accessId !== accessId) ||
        typeof expiresAt !== "string" ||
        !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(expiresAt) ||
        !Number.isFinite(expires) ||
        expires <= Date.now() ||
        new Date(expires).toISOString().slice(0, 19) !== expiresAt.slice(0, 19) ||
        !Number.isInteger(maxAgeSeconds) ||
        maxAgeSeconds < 0 ||
        maxAgeSeconds > (purpose === "admin" ? 0 : 60)
      )
        throw new AccessUnavailable();
      return { accessId, expires };
    } catch {
      throw new AccessUnavailable();
    }
  }
  return {
    exchange: (idToken) => post("exchange", { idToken }),
    check: (accessId) => post("check", { accessId }),
    claim: () => post("notices", { action: "claim" }),
    ack: (id, lease) => post("notices", { action: "ack", id, lease }),
    releaseStats: () => ({ ...releases }),
    async release(accessId) {
      if (!accessId) return;
      // Only release is retried. All other requests, including exchange, are
      // single attempts even when the outcome is unknown.
      for (let attempt = 0; attempt < 2; attempt++) {
        const status = await send("release", { accessId }).then(
          (res) => res.status,
          () => 0,
        );
        if (status === 204) {
          releases.confirmed++;
          return true;
        }
        if (attempt || (status && status < 500)) break;
        releases.retried++;
        await delay(100);
      }
      releases.unconfirmed++;
      console.warn(
        JSON.stringify({ event: "community_release_unconfirmed", purpose, ...releases }),
      );
      return false;
    },
  };
}

function validatedAccess(env, prefix, serviceKey, purpose, seen = new Set()) {
  if (!["reader", "admin"].includes(purpose) || !/^[\w-]{32,128}$/.test(serviceKey ?? ""))
    throw new Error("Invalid service access settings");
  const url = checkedUrl(env[prefix + "ACCESS_URL"], env.NODE_ENV === "production");
  return accessClient(accessTransport(env, prefix, url, serviceKey, seen), purpose);
}

export function serviceAccess(env, purpose) {
  const prefix = purpose === "admin" ? "ADMIN_OIDC_" : "COMMUNITY_OIDC_";
  if ((env[prefix + "MODE"] || "authority") !== "authority")
    throw new Error("Expected authority mode");
  return validatedAccess(env, prefix, readSetting(env, prefix + "ACCESS_SECRET"), purpose);
}

function provider(env, purpose, seen) {
  const admin = purpose === "admin";
  const prefix = admin ? "ADMIN_OIDC_" : "COMMUNITY_OIDC_";
  const issuer = env[prefix + "ISSUER"];
  const clientId = env[prefix + "CLIENT_ID"];
  const mode = env[prefix + "MODE"] || "authority";
  const secret = readSetting(env, prefix + "CLIENT_SECRET");
  const serviceKey = readSetting(env, prefix + "ACCESS_SECRET");
  const accessUrl = env[prefix + "ACCESS_URL"];
  const hasService = serviceKey || accessUrl || hasAccessTLS(env, prefix);
  if (!issuer && !clientId && !secret && !hasService) return null;
  const production = env.NODE_ENV === "production";
  const server = checkedUrl(issuer, production);
  const origin = checkedOrigin(
    env[admin ? "COMMUNITY_ADMIN_ORIGIN" : "COMMUNITY_SITE_ORIGIN"],
    production,
  );
  const legacyAdmin = admin && mode === "legacy";
  const adminSubject = legacyAdmin ? readSetting(env, "ADMIN_OIDC_SUB") : null;
  // Never silently expand an installation that still expects local approval.
  if (
    admin &&
    (env.ADMIN_OIDC_ENROLL_ONLY === "true" ||
      (!legacyAdmin && (env.ADMIN_OIDC_SUB || env.ADMIN_OIDC_SUB_FILE)))
  )
    throw new Error("Remove obsolete administrator restrictions before enabling SEER admission");
  if (
    !clientId?.trim() ||
    !secret?.trim() ||
    (legacyAdmin && !adminSubject?.trim()) ||
    !["legacy", "authority"].includes(mode)
  )
    throw new Error("Incomplete " + prefix + " configuration");
  if (mode === "legacy" && hasService) {
    throw new Error("Legacy client cannot use authority access");
  }
  for (const value of [secret, serviceKey].filter(Boolean)) {
    if (seen.has(value)) throw new Error("Separate client and service identities required");
    seen.add(value);
  }
  const callback = origin + (admin ? "/api/admin/oidc/callback" : "/api/account/oidc/callback");
  const version = hash(
    JSON.stringify([
      purpose,
      issuer,
      clientId,
      callback,
      adminSubject,
      admin && mode === "authority" ? "direct-admission-v1" : false,
      mode,
      accessUrl,
      env[prefix + "VERSION"] ?? "1",
    ]),
  );
  const execute = [oidc.enableNonRepudiationChecks];
  if (server.protocol === "http:") execute.push(oidc.allowInsecureRequests);

  async function discover() {
    const auth =
      mode === "authority" ? oidc.ClientSecretBasic(secret) : oidc.ClientSecretPost(secret);
    const config = await oidc.discovery(
      server,
      clientId,
      { id_token_signed_response_alg: "RS256" },
      auth,
      { execute, timeout: 8 },
    );
    validateMetadata(config.serverMetadata());
    return config;
  }

  function validateMetadata(metadata) {
    if (
      metadata.issuer !== issuer ||
      !metadata.id_token_signing_alg_values_supported?.includes("RS256") ||
      !metadata.code_challenge_methods_supported?.includes("S256") ||
      !metadata.response_types_supported?.includes("code")
    )
      throw new Error("Invalid discovery");
    const endpoints = {
      authorization_endpoint: "/oauth2/authorize",
      token_endpoint: "/oauth2/token",
      userinfo_endpoint: "/oauth2/userinfo",
      jwks_uri: "/jwks",
    };
    for (const [field, path] of Object.entries(endpoints)) {
      if (
        checkedUrl(metadata[field], production).origin !== server.origin ||
        (mode === "authority" && metadata[field] !== issuer + path)
      )
        throw new Error("Invalid OIDC endpoint");
    }
    if (
      mode === "authority" &&
      !metadata.token_endpoint_auth_methods_supported?.includes("client_secret_basic")
    )
      throw new Error("Invalid client authentication");
  }

  async function adminFetch(url, options) {
    const response = await fetch(url, { ...options, redirect: "error" });
    if (response.ok && String(url).endsWith("/.well-known/openid-configuration"))
      validateMetadata(await response.clone().json());
    return response;
  }

  let configuration;
  return {
    purpose,
    mode,
    origin,
    callback,
    issuer,
    clientId,
    adminSubject: adminSubject ?? null,
    version,
    access: mode === "authority" ? validatedAccess(env, prefix, serviceKey, purpose, seen) : null,
    ...(admin &&
      mode === "authority" && {
        createAdminAuth(options) {
          return createAuth({
            ...options,
            appUrl: origin,
            frameOrigin: env.SEER_FRAME_ORIGIN || "https://id-embed.seeridia.link",
            issuer,
            clientId,
            clientSecret: secret,
            fetch: adminFetch,
          });
        },
      }),
    config() {
      configuration ??= discover().catch(() => {
        configuration = undefined;
        throw new AccessUnavailable();
      });
      return configuration;
    },
  };
}

export function configureProviders(env) {
  const seen = new Set([env.EDITOR_CONTRIBUTIONS_TOKEN].filter(Boolean));
  const reader = provider(env, "reader", seen);
  const admin = provider(env, "admin", seen);
  if (admin && reader && (admin.clientId === reader.clientId || admin.origin === reader.origin))
    throw new Error("Separate admin and reader clients and origins required");
  return { reader, admin };
}
