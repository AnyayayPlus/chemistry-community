import http from "node:http";
import { once } from "node:events";
import { generateKeyPairSync, createHash, randomUUID, sign, randomBytes } from "node:crypto";

const random = () => randomBytes(32).toString("base64url");

// Synthetic issuer. The actual RP performs discovery, code redemption, signature
// and UserInfo verification. Central directory policy is simulated in this fixture.
export async function testIssuer({ legacy = false } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" };
  const codes = new Map(),
    accessTokens = new Map(),
    issued = new Map(),
    admissions = new Map();
  const clients = Object.fromEntries(
    ["reader", "admin"].map((purpose) => [
      purpose,
      {
        id: purpose + "-client",
        secret: random(),
        service: random(),
      },
    ]),
  );
  const settings = {
    includeEmailInIdToken: true,
    group: true,
    proof: true,
    checks: 0,
    exchanges: 0,
    releases: 0,
    notices: [],
    acknowledged: 0,
  };
  const identity = { sub: "local-reader", email: "reader@example.test", email_verified: true };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const send = (body, status = 200) => {
      res.writeHead(status, {
        "content-type": "application/json",
        "cache-control": "private, no-store",
      });
      res.end(JSON.stringify(body));
    };
    let body = "";
    for await (const chunk of req) body += chunk;
    if (
      url.pathname ===
      new URL(issuer).pathname.replace(/\/$/, "") + "/.well-known/openid-configuration"
    )
      return send({
        issuer,
        authorization_endpoint: issuer + "/oauth2/authorize",
        token_endpoint: issuer + "/oauth2/token",
        userinfo_endpoint: issuer + "/oauth2/userinfo",
        jwks_uri: issuer + "/jwks",
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: [
          legacy ? "client_secret_post" : "client_secret_basic",
        ],
        ...settings.metadata,
      });
    if (url.pathname.endsWith("/jwks")) return send({ keys: [jwk] });
    if (url.pathname.endsWith("/userinfo")) {
      const user = accessTokens.get(req.headers.authorization);
      return user ? send({ ...user, ...settings.info }) : send({}, 401);
    }
    if (url.pathname.endsWith("/authorize")) {
      const args = Object.fromEntries(url.searchParams),
        callback = new URL(args.redirect_uri);
      if (
        callback.hostname !== "127.0.0.1" ||
        args.code_challenge_method !== "S256" ||
        args.scope !== "openid profile email" ||
        !args.nonce ||
        !args.state
      )
        return send({}, 400);
      if (settings.holdAuthorization) {
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        return res.end("<p>SEER</p>");
      }
      callback.searchParams.set("state", args.state);
      if (!legacy) callback.searchParams.set("iss", issuer);
      if (settings.cancel) callback.searchParams.set("error", "access_denied");
      else {
        const code = randomUUID();
        codes.set(code, { ...args, proof: settings.proof, group: settings.group });
        callback.searchParams.set("code", code);
      }
      res.writeHead(303, { location: callback.href });
      return res.end();
    }
    if (url.pathname.endsWith("/token") && req.method === "POST") {
      const params = new URLSearchParams(body),
        code = params.get("code");
      const grant = codes.get(code);
      codes.delete(code);
      const client = Object.values(clients).find((item) => item.id === grant?.client_id);
      if (
        !grant ||
        !client ||
        (legacy
          ? params.get("client_id") !== client.id || params.get("client_secret") !== client.secret
          : !req.headers.authorization?.startsWith("Basic ") ||
            decodeURIComponent(
              Buffer.from(req.headers.authorization.slice(6), "base64").toString(),
            ) !==
              client.id + ":" + client.secret) ||
        grant.redirect_uri !== params.get("redirect_uri") ||
        grant.code_challenge !==
          createHash("sha256")
            .update(params.get("code_verifier") || "")
            .digest("base64url")
      )
        return send({ error: "invalid_grant" }, 400);
      const iat = Math.floor(Date.now() / 1000);
      const payload = {
        ...(settings.includeEmailInIdToken ? identity : { sub: identity.sub }),
        iss: issuer,
        aud: grant.client_id,
        iat,
        exp: iat + 120,
        nonce: grant.nonce,
        sid: randomUUID(),
        ...settings.claims,
      };
      const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
      const head = encode({ alg: "RS256", kid: "test" }) + "." + encode(payload);
      const idToken =
        head + "." + sign("RSA-SHA256", Buffer.from(head), privateKey).toString("base64url");
      const accessToken = random();
      accessTokens.set("Bearer " + accessToken, { ...identity });
      issued.set(idToken, grant);
      return send({
        token_type: "Bearer",
        access_token: accessToken,
        expires_in: 120,
        id_token: idToken,
      });
    }
    if (url.pathname.startsWith("/internal/v1/access/") && req.method === "POST") {
      const purpose = Object.keys(clients).find(
        (key) => req.headers.authorization === "Bearer " + clients[key].service,
      );
      if (!purpose || req.headers.origin || legacy) return send({}, 401);
      const payload = JSON.parse(body);
      const action = url.pathname.split("/").at(-1);
      if (action === "notices") {
        if (payload.action === "claim") return send({ items: settings.notices });
        if (
          payload.action === "ack" &&
          settings.notices.some((n) => n.id === payload.id && n.lease === payload.lease)
        ) {
          if (settings.ackFail) return send({}, 503);
          settings.acknowledged++;
          return send(null, 204);
        }
        return send({}, 400);
      }
      if (Object.keys(payload).length !== 1) return send({}, 400);
      if (action === "exchange") {
        settings.exchanges++;
        const grant = issued.get(payload.idToken);
        if (settings.exchangeStatus) return send({}, settings.exchangeStatus);
        if (
          !grant ||
          grant.client_id !== clients[purpose].id ||
          (purpose === "admin" && (!grant.group || !grant.proof || !settings.group))
        )
          return send({}, 403);
        issued.delete(payload.idToken);
        const admission = {
          accessId: "acc_" + random(),
          expiresAt: new Date(Date.now() + 86400_000).toISOString(),
          maxAgeSeconds: settings.maxAgeSeconds ?? (purpose === "admin" ? 0 : 60),
        };
        admissions.set(admission.accessId, { purpose, admission });
        if (settings.beforeExchangeResponse) await settings.beforeExchangeResponse();
        return send(admission, 201);
      }
      const entry = admissions.get(payload.accessId);
      if (action === "release") {
        settings.releases++;
        if (settings.releaseStatuses?.length) return send({}, settings.releaseStatuses.shift());
        if (settings.releaseFail) return send({}, 503);
        if (entry?.purpose === purpose) admissions.delete(payload.accessId);
        return send(null, 204);
      }
      if (action === "check") {
        settings.checks++;
        if (entry?.purpose !== purpose || (purpose === "admin" && !settings.group))
          return send({}, 403);
        if (settings.check) return settings.check(send, entry.admission);
        return send(entry.admission);
      }
    }
    send({}, 404);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const issuer = origin + (legacy ? "/application/o/notes" : "/api/auth");
  function environment(purpose = "reader") {
    const admin = purpose === "admin";
    const prefix = admin ? "ADMIN_OIDC_" : "COMMUNITY_OIDC_";
    const client = clients[purpose];
    return {
      [prefix + "ISSUER"]: issuer,
      [prefix + "CLIENT_ID"]: client.id,
      [prefix + "CLIENT_SECRET"]: client.secret,
      [prefix + "MODE"]: legacy ? "legacy" : "authority",
      ...(!legacy && {
        [prefix + "ACCESS_URL"]: origin + "/internal/v1/access",
        [prefix + "ACCESS_SECRET"]: client.service,
      }),
      ...(admin
        ? {
            COMMUNITY_ADMIN_ORIGIN: "http://127.0.0.1:3000",
            ...(legacy && { ADMIN_OIDC_SUB: "directory-admin" }),
          }
        : { COMMUNITY_SITE_ORIGIN: "http://127.0.0.1:5173" }),
    };
  }
  return {
    origin,
    issuer,
    identity,
    settings,
    environment,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
