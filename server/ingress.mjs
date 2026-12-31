import { isIP } from "node:net";
import { timingSafeEqual, createHash } from "node:crypto";
import { checkedOrigin, readSetting } from "./authority-access.mjs";
import { validIngressProof } from "./ingress-proof.mjs";
import { FEEDBACK_CREDIT_PATH } from "./feedback-credits.mjs";

const digest = (value) => createHash("sha256").update(value).digest();
const normalize = (address) => address?.replace(/^::ffff:(?=\d+\.)/, "");
const hostMatches = (req, origin) => origin && req.headers.host === new URL(origin).host;

// The private gateway must strip incoming copies and inject its proof only
// on the EasyTier route. Forwarded host and client IP headers are untrusted.
export function ingress(env, providers, hasPassword) {
  const production = env.NODE_ENV === "production";
  const adminOrigin =
    env.COMMUNITY_ADMIN_ORIGIN && checkedOrigin(env.COMMUNITY_ADMIN_ORIGIN, production);
  const readerOrigin =
    providers.reader?.origin ||
    (env.COMMUNITY_SITE_ORIGIN && checkedOrigin(env.COMMUNITY_SITE_ORIGIN, production));
  const recoveryOrigin =
    (env.COMMUNITY_RECOVERY_ORIGIN && checkedOrigin(env.COMMUNITY_RECOVERY_ORIGIN, production)) ||
    (!production &&
      !providers.admin &&
      adminOrigin &&
      ["localhost", "127.0.0.1", "[::1]"].includes(new URL(adminOrigin).hostname) &&
      adminOrigin);
  const gateway = readSetting(env, "ADMIN_INGRESS_SECRET");
  const editorHost = env.COMMUNITY_EDITOR_HOST;
  if (
    (production && env.EDITOR_CONTRIBUTIONS_TOKEN && !editorHost) ||
    (editorHost &&
      (!/^[a-z0-9._-]+(?::[0-9]{1,5})?$/.test(editorHost) ||
        [readerOrigin, adminOrigin, recoveryOrigin].some(
          (site) => site && new URL(site).host === editorHost,
        )))
  )
    throw new Error("Separate editor service host required");
  const feedbackToken = readSetting(env, "FEEDBACK_CREDITS_TOKEN");
  const feedbackHost = env.COMMUNITY_FEEDBACK_HOST;
  // Keep the machine-only capability separate from every browser/admin origin
  // and from the (unrelated) editor service. It is disabled by default.
  if (feedbackToken || feedbackHost) {
    const validHost =
      typeof feedbackHost === "string" &&
      /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?(?::[0-9]{1,5})?$/.test(feedbackHost);
    const host = validHost ? new URL("https://" + feedbackHost).hostname : null;
    const existingHosts = [
      readerOrigin,
      adminOrigin,
      recoveryOrigin,
      providers.admin?.origin,
      editorHost && "https://" + editorHost,
    ]
      .filter(Boolean)
      .map((origin) => new URL(origin).hostname);
    if (
      !validHost ||
      !feedbackToken ||
      !/^[A-Za-z0-9_-]{32,128}$/.test(feedbackToken) ||
      existingHosts.includes(host) ||
      (production && (host === "localhost" || isIP(host))) ||
      [
        env.EDITOR_CONTRIBUTIONS_TOKEN,
        gateway,
        readSetting(env, "ADMIN_PASSWORD"),
        readSetting(env, "ADMIN_OIDC_CLIENT_SECRET"),
        readSetting(env, "ADMIN_OIDC_ACCESS_SECRET"),
        readSetting(env, "COMMUNITY_OIDC_CLIENT_SECRET"),
        readSetting(env, "COMMUNITY_OIDC_ACCESS_SECRET"),
        readSetting(env, "FEEDBACK_GITHUB_READ_TOKEN"),
      ]
        .filter(Boolean)
        .includes(feedbackToken)
    )
      throw new Error("Separate feedback credit service host and credentials required");
  }
  const peers = new Set(
    (env.ADMIN_TRUSTED_PEERS || (production ? "" : "127.0.0.1,::1"))
      .split(",")
      .filter(Boolean)
      .map((ip) => normalize(ip.trim())),
  );
  if (
    production &&
    (!peers.size || !validIngressProof(gateway) || (hasPassword && !recoveryOrigin))
  )
    throw new Error("Private administrator ingress required");
  if (
    [...peers].some((peer) => !isIP(peer)) ||
    (recoveryOrigin &&
      [readerOrigin, providers.admin?.origin, production && adminOrigin].some(
        (origin) =>
          origin &&
          (origin === recoveryOrigin ||
            (production && new URL(origin).hostname === new URL(recoveryOrigin).hostname)),
      ))
  )
    throw new Error("Invalid private administrator ingress");

  function privateRoute(req) {
    const peer = normalize(req.socket.remoteAddress);
    if (!peers.has(peer)) return null;
    if (
      gateway &&
      !timingSafeEqual(digest(gateway), digest(req.headers["x-community-ingress"] ?? ""))
    )
      return null;
    if (providers.admin && hostMatches(req, adminOrigin))
      return { origin: adminOrigin, kind: "sso" };
    if (hasPassword && hostMatches(req, recoveryOrigin))
      return { origin: recoveryOrigin, kind: "recovery" };
    // Password-only local development (the Vite proxy preserves the Host).
    if (
      !production &&
      hasPassword &&
      !providers.admin &&
      !recoveryOrigin &&
      /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(req.headers.host)
    )
      return { origin: "http://" + req.headers.host, kind: "recovery" };
    return null;
  }

  function allowed(req, path) {
    if (path === FEEDBACK_CREDIT_PATH)
      return (
        Boolean(feedbackToken && feedbackHost) &&
        req.method === "POST" &&
        req.headers.host === feedbackHost &&
        !req.headers.origin &&
        !req.headers.cookie
      );
    // This host is never an accidental path to the administrative or editor
    // APIs (including in development with a permissive local editor ingress).
    if (feedbackHost && req.headers.host === feedbackHost) return false;
    if (path === "/api/public" || path === "/api/public/editor-contributors")
      return ["GET", "HEAD"].includes(req.method);
    if (path === "/api/internal/editor-identity" || path === "/api/internal/editor-contributions")
      return (
        req.method === "POST" &&
        !req.headers.origin &&
        (!editorHost || req.headers.host === editorHost)
      );
    if (path.startsWith("/api/account/") || path.startsWith("/u/"))
      return hostMatches(req, providers.reader?.origin);
    const route = privateRoute(req);
    if (!route) return false;
    if (
      path.startsWith("/api/admin/") &&
      path !== "/api/admin/login-options" &&
      route.kind !== "sso"
    )
      return false;
    if (path === "/api/login" && route.kind !== "recovery") return false;
    if (req.method !== "GET" && req.method !== "HEAD" && req.headers.origin !== route.origin)
      return false;
    return true;
  }

  return { allowed, privateRoute };
}
