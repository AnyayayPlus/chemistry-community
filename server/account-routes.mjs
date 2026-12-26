import { sendResponse, toRequest } from "@seeridia/authority-server/node";
import { LoginDenied, PendingReview, validName } from "./accounts.mjs";
import { AccessUnavailable } from "./authority-access.mjs";
import { page, privateHistory, publicProfile } from "./account-pages.mjs";

function redirect(res, location, cookies = []) {
  res.writeHead(303, {
    Location: location,
    "Set-Cookie": cookies,
    "Cache-Control": "private, no-store",
    "Referrer-Policy": "no-referrer",
  });
  res.end();
}

async function displayName(req) {
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 2048) return null;
    chunks.push(chunk);
  }
  const body = Buffer.concat(chunks).toString("utf8");
  const type = req.headers["content-type"]?.split(";")[0];
  if (type === "application/x-www-form-urlencoded") return new URLSearchParams(body).get("name");
  if (type === "application/json") {
    try {
      return JSON.parse(body)?.name;
    } catch {
      return null;
    }
  }
  return null;
}

export function accountRoutes({ db, accounts, credits, json, ingress }) {
  return async function route(req, res, url) {
    const path = url.pathname,
      method = req.method;
    if (path === "/api/internal/editor-identity") {
      if (method !== "POST" || !credits.authorized(req.headers.authorization))
        return json(res, 403, { error: "需要投稿服务凭据" });
      const user = await accounts.submissionIdentity(req.headers);
      if (!user) return json(res, 401, { code: "login_required" });
      if (!user.display_name) return json(res, 428, { code: "name_required" });
      return json(res, 200, {
        accountId: user.id,
        name: user.display_name,
        email: user.email,
        profileUrl: "/u/" + user.public_id,
        submissionsUrl: "/api/account/submissions",
      });
    }
    if (path.startsWith("/u/")) {
      const id = path.match(/^\/u\/([0-9a-f-]{36})$/)?.[1];
      const user =
        id &&
        db
          .prepare(
            "SELECT id, public_id, display_name FROM community_accounts WHERE public_id=? AND display_name IS NOT NULL",
          )
          .get(id);
      if (method !== "GET" && method !== "HEAD") return json(res, 405, { error: "不支持的请求" });
      if (!user) return page(res, 404, "找不到这个主页", "");
      return publicProfile(res, user, credits.submissions(user.id, true));
    }
    if (path === "/api/admin/login-options" && method === "GET") {
      const route = ingress.privateRoute(req);
      const sso = route?.kind === "sso";
      return json(res, 200, {
        sso,
        ...(sso && accounts.adminSdk ? { sdk: true } : {}),
        legacy: route?.kind === "recovery",
        ...(sso && accounts.providers.admin?.enrollOnly ? { enrollOnly: true } : {}),
      });
    }
    const admin = path.startsWith("/api/admin/");
    const purpose = admin ? "admin" : "reader";
    const prefix = admin ? "/api/admin/" : "/api/account/";
    if (!path.startsWith(prefix)) return false;
    const provider = accounts.providers[purpose];
    if (!provider) return json(res, 503, { error: "站点尚未配置账号登录" });
    if (method === "POST" && req.headers.origin !== provider.origin)
      return json(res, 403, { error: "请求来源不允许" });
    const action = path.slice(prefix.length);
    if (admin && accounts.adminSdk) {
      if (!path.startsWith(accounts.adminSdk.basePath + "/"))
        return json(res, 404, { error: "接口不存在" });
      let request;
      try {
        request = toRequest(req, provider.origin);
      } catch {
        return json(res, 400, { error: "无效的登录请求" });
      }
      return sendResponse(res, await accounts.adminSdk.handle(request));
    }
    if (action === "login" && method === "POST") {
      if (url.searchParams.has("seer_popup") || url.searchParams.has("seer_cancel"))
        return json(res, 400, { error: "登录窗口参数无效" });
      try {
        const result = await accounts.start(purpose, url.searchParams.get("returnTo"));
        return redirect(res, result.location, result.cookies);
      } catch {
        return page(res, 503, "暂时无法连接统一登录", "<p>返回上一页可继续处理草稿。</p>");
      }
    }
    if (action === "oidc/callback" && method === "GET") {
      try {
        const result = await accounts.finish(purpose, url.searchParams, req.headers);
        return redirect(res, result.location, result.cookies);
      } catch (error) {
        if (error instanceof PendingReview)
          return page(
            res,
            403,
            "需要核验账号归属",
            "<p>请将核验编号交给管理员，核验后从原页重新登录。草稿保留在原浏览器。</p><p>" +
              error.reference +
              "</p>",
          );
        if (error instanceof AccessUnavailable)
          return page(res, 503, "暂时无法核验登录", "<p>请返回原页，稍后重新发起登录。</p>");
        if (!(error instanceof LoginDenied)) {
          console.error(JSON.stringify({ event: "community_callback_failed", purpose }));
          res.setHeader("Referrer-Policy", "no-referrer");
          throw error;
        }
        return page(
          res,
          403,
          "登录未完成",
          "<p>请确认邮箱已经验证、账号具有访问权限，再返回原页重试。</p>",
        );
      }
    }
    if (admin) return json(res, 404, { error: "接口不存在" });
    if (method === "POST" && action === "logout") {
      const result = await accounts.logout(req.headers, purpose);
      if (result.unconfirmed) res.setHeader("X-Community-Release", "unconfirmed");
      return redirect(res, "/", result.cookies);
    }
    // Finish reading the request before the online decision, including on slow uploads.
    const name = method === "POST" && action === "profile" ? await displayName(req) : null;
    const user = await accounts.current(req.headers);
    if (!user) return json(res, 401, { error: "投稿会话已过期" });
    if (method === "GET" && action === "session")
      return json(res, 200, { name: user.display_name });
    if (method === "GET" && action === "submissions")
      return privateHistory(res, user, credits.submissions(user.id));
    if (method === "POST" && action === "profile") {
      if (!validName(name)) return json(res, 422, { error: "请输入 1 至 80 个字符的公开署名" });
      db.prepare("UPDATE community_accounts SET display_name=? WHERE id=?").run(
        name.trim(),
        user.id,
      );
      if (req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded"))
        return redirect(res, "/api/account/submissions");
      return json(res, 200, { ok: true });
    }
    return json(res, 404, { error: "接口不存在" });
  };
}
