import { readFileSync } from "node:fs";
import { request } from "node:http";
import { createServer } from "node:https";
import { resolve } from "node:path";
import { validIngressProof } from "./ingress-proof.mjs";

// Run in a separate container sharing only the application's network namespace.
// The proof travels over loopback. Never grant the proxy access to SQLite or OIDC secrets.
const routes = new Map([
  ["/api/admin/login-options", ["GET"]],
  ["/api/login", ["POST"]],
  ["/api/admin/login", ["POST"]],
  ["/api/admin/oidc/callback", ["GET"]],
  ["/api/admin/oidc/login", ["POST"]],
  ["/api/admin/oidc/complete", ["POST"]],
  ["/api/admin/oidc/cancel", ["POST"]],
  ["/api/admin/oidc/session", ["GET"]],
  ["/api/admin/oidc/logout", ["POST"]],
  ["/api/logout", ["POST"]],
  ["/api/entries", ["GET", "POST"]],
]);

function allowed(path, method, recovery) {
  if (path === "/api/login" && !recovery) return false;
  if (recovery && path.startsWith("/api/admin/") && path !== "/api/admin/login-options")
    return false;
  if (routes.has(path)) return routes.get(path).includes(method);
  if (/^\/api\/entries\/\d+$/.test(path)) return ["PUT", "DELETE"].includes(method);
  return (
    ["GET", "HEAD"].includes(method) &&
    (path === "/" || path === "/favicon.svg" || /^\/assets\/[\w.-]+$/.test(path))
  );
}

function host(origin) {
  const parsed = new URL(origin);
  if (parsed.protocol !== "https:" || parsed.origin !== origin)
    throw new Error("Canonical HTTPS origin required");
  return parsed.host;
}

function deny(res, status) {
  if (res.headersSent) return res.destroy();
  res.writeHead(status, { "Cache-Control": "private, no-store" });
  res.end();
}

export function privateProxy({ tls, admin, recovery, proof, port = 3000 }) {
  const main = admin ? host(admin) : null;
  const rescue = recovery ? host(recovery) : null;
  if (
    (!main && !rescue) ||
    (main && rescue && new URL(admin).hostname === new URL(recovery).hostname) ||
    !validIngressProof(proof)
  )
    throw new Error("Independent private hosts and ingress proof required");
  return createServer(
    {
      ...tls,
      minVersion: "TLSv1.2",
      requestCert: true,
      rejectUnauthorized: true,
      requestTimeout: 20000,
      headersTimeout: 10000,
    },
    (req, res) => {
      const { method, url } = req;
      const { host: target, origin } = req.headers;
      const path = url.split("?", 1)[0];
      if (
        !req.socket.authorized ||
        req.headersDistinct.host?.length !== 1 ||
        (target !== main && target !== rescue) ||
        !allowed(path, method, target === rescue) ||
        (!["GET", "HEAD"].includes(method) &&
          (req.headersDistinct.origin?.length !== 1 || origin !== "https://" + target))
      )
        return deny(res, 403);
      const headers = { host: target, "x-community-ingress": proof };
      for (const key of [
        "cookie",
        "content-type",
        "accept",
        "origin",
        "sec-fetch-dest",
        "sec-fetch-site",
      ]) {
        if (req.headers[key] !== undefined) headers[key] = req.headers[key];
      }
      const upstream = request(
        { host: "127.0.0.1", port, method, path: url, headers, timeout: 15000 },
        (response) => {
          const out = { "cache-control": "private, no-store" };
          for (const key of [
            "content-type",
            "content-security-policy",
            "referrer-policy",
            "x-content-type-options",
            "x-frame-options",
            "x-community-release",
            "location",
            "retry-after",
            "set-cookie",
          ]) {
            if (response.headers[key] !== undefined) out[key] = response.headers[key];
          }
          res.writeHead(response.statusCode, out);
          response.on("error", () => res.destroy());
          response.pipe(res);
        },
      );
      upstream.on("timeout", () => upstream.destroy());
      upstream.on("error", () => deny(res, 502));
      req.on("error", () => upstream.destroy());
      res.on("close", () => {
        if (!res.writableFinished) upstream.destroy();
      });
      req.pipe(upstream);
    },
  );
}

if (import.meta.main) {
  const read = (name) => readFileSync(resolve("/run/secrets", name));
  privateProxy({
    tls: { key: read("gate.key"), cert: read("gate.crt"), ca: read("edge-ca.crt") },
    admin: process.env.COMMUNITY_ADMIN_ORIGIN,
    recovery: process.env.COMMUNITY_RECOVERY_ORIGIN,
    proof: read("ingress").toString("utf8").trim(),
  }).listen(8443, "0.0.0.0");
}
