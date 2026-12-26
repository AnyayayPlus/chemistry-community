import { createPrivateKey, X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { request as http } from "node:http";
import { request as https } from "node:https";
import { isIP } from "node:net";
import { checkServerIdentity, createSecureContext } from "node:tls";

const base = "/internal/v1/access";
const actions = new Set(["exchange", "check", "release", "notices"]);
const tlsNames = ["ACCESS_CERT", "ACCESS_KEY", "ACCESS_CA"];

export function hasAccessTLS(env, prefix) {
  return tlsNames.some((name) => env[prefix + name] || env[prefix + name + "_FILE"]);
}

function clientContext(env, prefix, seen) {
  try {
    const [cert, key, ca] = tlsNames.map((name) => {
      const file = env[prefix + name + "_FILE"];
      if (!file || env[prefix + name]) throw new Error();
      return readFileSync(file);
    });
    const client = new X509Certificate(cert);
    const root = new X509Certificate(ca);
    const now = new Date();
    if (
      client.ca ||
      !root.ca ||
      [client, root].some((c) => c.validFromDate > now || c.validToDate <= now) ||
      !client.checkPrivateKey(createPrivateKey(key))
    )
      throw new Error();
    // Different certificate serials alone do not imply distinct client keys.
    const identity = client.publicKey.export({ type: "spki", format: "pem" });
    if (seen.has(identity)) throw new Error();
    seen.add(identity);
    return createSecureContext({ cert, key, ca, minVersion: "TLSv1.2" });
  } catch {
    throw new Error("Invalid or shared " + prefix + "access TLS configuration");
  }
}

// The context is private to this service and purpose. Never install a global
// agent, use the OIDC transport, forward a browser header or follow Location.
export function accessTransport(env, prefix, url, serviceKey, seen) {
  const secure = url.protocol === "https:";
  const other = prefix === "ADMIN_OIDC_" ? "COMMUNITY_OIDC_" : "ADMIN_OIDC_";
  if (
    env[prefix + "ACCESS_URL"] !== url.origin + base ||
    (env.SEER_SERVICE_ORIGIN && env.SEER_SERVICE_ORIGIN !== url.origin) ||
    (env[other + "ACCESS_URL"] && env[other + "ACCESS_URL"] !== url.origin + base) ||
    (!secure &&
      (env.NODE_ENV === "production" ||
        hasAccessTLS(env, prefix) ||
        url.protocol !== "http:" ||
        !["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))) ||
    (secure &&
      (isIP(url.hostname) ||
        url.hostname.startsWith("[") ||
        [env.COMMUNITY_OIDC_ISSUER, env.ADMIN_OIDC_ISSUER].some(
          (issuer) => issuer && URL.parse(issuer)?.hostname === url.hostname,
        )))
  )
    throw new Error("Invalid service access origin");
  const tls = secure
    ? {
        secureContext: clientContext(env, prefix, seen),
        servername: url.hostname,
        rejectUnauthorized: true,
        checkServerIdentity,
      }
    : {};
  const request = secure ? https : http;
  const origin = url.origin;
  return async (action, body) => {
    const payload = Buffer.from(JSON.stringify(body));
    if (!actions.has(action) || payload.length > 17000) throw new Error("Invalid access request");
    const response = await new Promise((resolve, reject) => {
      const req = request(
        origin + base + "/" + action,
        {
          ...tls,
          agent: false,
          method: "POST",
          headers: {
            host: url.host,
            authorization: "Bearer " + serviceKey,
            "content-type": "application/json",
            "content-length": payload.length,
          },
          signal: AbortSignal.timeout(action === "release" ? 1800 : 4000),
        },
        resolve,
      );
      req.on("error", reject);
      req.end(payload);
    });
    const chunks = [];
    const limit = action === "notices" ? 65536 : 2048;
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > limit) throw new Error("Invalid access response");
      chunks.push(chunk);
    }
    if (!response.complete) throw new Error("Incomplete access response");
    return {
      status: response.statusCode,
      json() {
        if (response.headers["content-type"]?.split(";")[0] !== "application/json")
          throw new Error("Invalid access response");
        return JSON.parse(Buffer.concat(chunks).toString("utf8"));
      },
    };
  };
}
