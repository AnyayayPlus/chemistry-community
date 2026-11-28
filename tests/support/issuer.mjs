import http from "node:http";
import { once } from "node:events";
import { generateKeyPairSync, createHash, randomUUID, sign } from "node:crypto";

// Loopback OIDC provider for exercising the real RP, including discovery, JWKS and PKCE.
export async function testIssuer() {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: "jwk" }), kid: "test", alg: "RS256", use: "sig" };
  const codes = new Map();
  const accessTokens = new Map();
  const settings = { includeEmailInIdToken: true };
  const identity = { sub: "local-reader", email: "reader@example.test", email_verified: true };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const json = (body, status = 200) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (url.pathname === "/application/o/notes/.well-known/openid-configuration")
      return json({
        issuer,
        authorization_endpoint: origin + "/authorize",
        token_endpoint: origin + "/token",
        userinfo_endpoint: origin + "/userinfo",
        jwks_uri: origin + "/keys",
        response_types_supported: ["code"],
        subject_types_supported: ["public"],
        id_token_signing_alg_values_supported: ["RS256"],
        code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["client_secret_post"],
      });
    if (url.pathname === "/keys") return json({ keys: [jwk] });
    if (url.pathname === "/userinfo") {
      const user = accessTokens.get(req.headers.authorization);
      return user ? json(user) : json({ error: "invalid_token" }, 401);
    }
    if (url.pathname === "/authorize") {
      const args = Object.fromEntries(url.searchParams),
        callback = new URL(args.redirect_uri);
      if (callback.hostname !== "127.0.0.1" || args.code_challenge_method !== "S256")
        return json({}, 400);
      const code = randomUUID();
      codes.set(code, args);
      callback.searchParams.set("state", args.state);
      callback.searchParams.set("code", code);
      res.writeHead(303, { location: callback.href });
      return res.end();
    }
    if (url.pathname === "/token" && req.method === "POST") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const params = new URLSearchParams(body),
        code = params.get("code");
      const grant = codes.get(code);
      codes.delete(code);
      if (
        !grant ||
        grant.client_id !== params.get("client_id") ||
        grant.redirect_uri !== params.get("redirect_uri") ||
        grant.code_challenge !==
          createHash("sha256")
            .update(params.get("code_verifier") || "")
            .digest("base64url")
      )
        return json({ error: "invalid_grant" }, 400);
      const iat = Math.floor(Date.now() / 1000);
      const payload = {
        ...(settings.includeEmailInIdToken ? identity : { sub: identity.sub }),
        iss: issuer,
        aud: grant.client_id,
        iat,
        exp: iat + 120,
        nonce: grant.nonce,
      };
      const encode = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const head = encode({ alg: "RS256", kid: "test" }) + "." + encode(payload);
      const accessToken = randomUUID();
      accessTokens.set("Bearer " + accessToken, { ...identity });
      return json({
        token_type: "Bearer",
        access_token: accessToken,
        expires_in: 120,
        id_token:
          head + "." + sign("RSA-SHA256", Buffer.from(head), privateKey).toString("base64url"),
      });
    }
    json({}, 404);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const origin = "http://127.0.0.1:" + server.address().port;
  const issuer = origin + "/application/o/notes/";
  return {
    origin,
    issuer,
    identity,
    settings,
    close: () =>
      new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      }),
  };
}
