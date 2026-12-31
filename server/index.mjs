import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import { randomBytes, timingSafeEqual, createHash } from "node:crypto";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname, extname, resolve, sep } from "node:path";
import { editorContributions } from "./editor-contributions.mjs";
import { FEEDBACK_CREDIT_PATH, feedbackCredits } from "./feedback-credits.mjs";

import { activateAccounts } from "./accounts.mjs";
import { accountRoutes } from "./account-routes.mjs";
import { AccessUnavailable, configureProviders, readSetting } from "./authority-access.mjs";
import { ingress } from "./ingress.mjs";

const password = readSetting(process.env, "ADMIN_PASSWORD");
if (password && password.length < 12)
  throw new Error("Set ADMIN_PASSWORD to at least 12 characters");
const providers = configureProviders(process.env);
if (!password && !providers.admin) throw new Error("Configure an administrator login");
const boundary = ingress(process.env, providers, Boolean(password));
const dbPath = process.env.DATABASE_PATH || "./data/community.sqlite";
mkdirSync(dirname(dbPath), { recursive: true });
const db = new DatabaseSync(dbPath);
db.exec("PRAGMA busy_timeout=5000");
db.exec(
  `CREATE TABLE IF NOT EXISTS entries (id INTEGER PRIMARY KEY, category TEXT NOT NULL, position INTEGER NOT NULL, name TEXT NOT NULL, email TEXT, amount_cents INTEGER, currency TEXT, date TEXT, message TEXT, avatar TEXT, title TEXT, links TEXT, visible INTEGER NOT NULL DEFAULT 1)`,
);
const sessions = new Map();
const attempts = new Map();
const allowed = new Set(["members", "feedbackers", "appreciators"]);
const json = (res, status, data, extra = {}) => {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
    ...extra,
  });
  res.end(JSON.stringify(data));
};
const decode = (row) => ({
  ...row,
  links: row.links ? JSON.parse(row.links) : [],
  visible: Boolean(row.visible),
});
const list = () =>
  db.prepare("SELECT * FROM entries ORDER BY category, position, id").all().map(decode);
const secretHash = password ? createHash("sha256").update(password).digest() : null;
const identity = activateAccounts(db, providers);
const recoveryCookie = (value, maxAge) =>
  (process.env.NODE_ENV === "production" ? "__Host-" : "") +
  "cc_recovery=" +
  value +
  "; HttpOnly; SameSite=Strict; Path=/; Max-Age=" +
  maxAge +
  (process.env.NODE_ENV === "production" ? "; Secure" : "");
const staticDir = resolve("dist");
const credits = editorContributions(db, {
  repository: process.env.EDITOR_REPOSITORY,
  branch: process.env.EDITOR_BRANCH,
  token: process.env.EDITOR_CONTRIBUTIONS_TOKEN,
  accountsOnly: Boolean(identity.providers.reader),
  githubToken: process.env.EDITOR_GITHUB_READ_TOKEN,
});
const feedback = feedbackCredits(db, {
  token: readSetting(process.env, "FEEDBACK_CREDITS_TOKEN"),
  githubToken: readSetting(process.env, "FEEDBACK_GITHUB_READ_TOKEN"),
  botUserId: process.env.FEEDBACK_WALINE_BOT_USER_ID || "65",
});
const routeAccount = accountRoutes({
  db,
  accounts: identity,
  credits,
  json,
  ingress: boundary,
});
const syncCredits = () =>
  credits.sync().catch(() => console.error("Could not check editor contributions"));
setInterval(syncCredits, 60_000).unref();
void syncCredits();
const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://localhost");
    const path = url.pathname;
    if (!boundary.allowed(req, path)) return json(res, 403, { error: "入口不允许" });
    if ((await routeAccount(req, res, url)) !== false) return;
    if (path === "/api/public/editor-contributors" && ["GET", "HEAD"].includes(req.method)) {
      return json(
        res,
        200,
        { contributors: credits.list(url.searchParams.get("path")) },
        {
          "Access-Control-Allow-Origin": "*",
          "Cache-Control": "public, max-age=30, s-maxage=30",
        },
      );
    }
    if (path === "/api/public" && (req.method === "GET" || req.method === "HEAD")) {
      const result = { members: [], feedbackers: [], appreciators: [] };
      for (const r of list().filter((r) => r.visible)) {
        if (r.category === "members")
          result.members.push({ name: r.name, avatar: r.avatar, title: r.title, links: r.links });
        if (r.category === "feedbackers") result.feedbackers.push({ name: r.name });
        if (r.category === "appreciators")
          result.appreciators.push({
            name: r.name,
            amount: `${(r.amount_cents / 100).toFixed(2)} ${r.currency}`,
            date: r.date,
            message: r.message,
          });
      }
      const body = JSON.stringify(result);
      const etag = `"${createHash("sha256").update(body).digest("base64url")}"`;
      const headers = {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "public, max-age=60, s-maxage=86400, must-revalidate",
        ETag: etag,
        "Access-Control-Allow-Origin": "*",
        "X-Content-Type-Options": "nosniff",
      };
      const matches = (req.headers["if-none-match"] || "")
        .split(",")
        .some((tag) => tag.trim() === "*" || tag.trim().replace(/^W\//, "") === etag);
      if (matches) {
        res.writeHead(304, headers);
        return res.end();
      }
      res.writeHead(200, headers);
      return res.end(req.method === "HEAD" ? undefined : body);
    }
    if (path.startsWith("/api/")) {
      const registerCredit = path === "/api/internal/editor-contributions" && req.method === "POST";
      const registerFeedback = path === FEEDBACK_CREDIT_PATH && req.method === "POST";
      if (registerFeedback && !feedback.authorized(req.headers.authorization))
        return json(res, 403, { error: "需要反馈者登记服务凭据" });
      if (registerCredit && !credits.authorized(req.headers.authorization))
        return json(res, 403, { error: "需要投稿服务凭据" });
      let body = "";
      if (registerFeedback) req.setEncoding("utf8");
      for await (const chunk of req) {
        body += chunk;
        if (registerFeedback ? Buffer.byteLength(body, "utf8") > 4096 : body.length > 65536)
          return json(res, 413, { error: "内容过大" });
      }
      let input = {};
      if (body) {
        try {
          input = JSON.parse(body);
        } catch {
          return json(res, 400, { error: "JSON 格式错误" });
        }
      }
      if (registerFeedback) {
        const result = await feedback.record(input);
        return json(res, result.status, result.body);
      }
      if (registerCredit) {
        if (!(await identity.confirmSubmission(input?.contributor)))
          return json(res, 403, { error: "需要重新确认投稿身份" });
        const status = credits.record(input);
        return json(res, status, { ok: status < 300 });
      }
      if (path === "/api/login" && req.method === "POST") {
        if (!secretHash) return json(res, 403, { error: "请使用管理员统一登录" });
        const ip = req.socket.remoteAddress;
        const previous = attempts.get(ip) || [];
        const recent = previous.filter((t) => Date.now() - t < 15 * 60 * 1000);
        if (recent.length >= 10) return json(res, 429, { error: "尝试次数过多，请稍后再试" });
        const supplied = createHash("sha256")
          .update(String(input.password || ""))
          .digest();
        if (!timingSafeEqual(secretHash, supplied)) {
          attempts.set(ip, [...recent, Date.now()]);
          return json(res, 401, { error: "密码错误" });
        }
        attempts.delete(ip);
        const token = randomBytes(32).toString("hex");
        sessions.set(token, Date.now() + 15 * 60 * 1000);
        return json(
          res,
          200,
          { ok: true },
          {
            "Set-Cookie": recoveryCookie(token, 900),
          },
        );
      }
      const recovery = boundary.privateRoute(req)?.kind === "recovery";
      const prefix = recoveryCookie("", 0).split(";")[0];
      const token = (req.headers.cookie || "")
        .split(";")
        .map((x) => x.trim())
        .find((x) => x.startsWith(prefix))
        ?.slice(prefix.length);
      if (path === "/api/logout" && req.method === "POST") {
        if (recovery) sessions.delete(token);
        const result = recovery
          ? { cookies: [recoveryCookie("", 0)] }
          : await identity.logout(req.headers, "admin");
        if (result.unconfirmed) res.setHeader("X-Community-Release", "unconfirmed");
        return json(
          res,
          200,
          { ok: true },
          {
            "Set-Cookie": result.cookies,
          },
        );
      }
      const authenticated = recovery
        ? sessions.get(token) > Date.now()
        : await identity.current(req.headers, "admin");
      if (!authenticated) {
        if (recovery) sessions.delete(token);
        return json(res, 401, { error: "请先登录" });
      }
      const recordAction = () => {
        if (!recovery) identity.markAdminAction(req.headers);
      };
      if (path === "/api/entries" && req.method === "GET") return json(res, 200, list());
      const match = path.match(/^\/api\/entries(?:\/(\d+))?$/);
      if (match && req.method === "DELETE" && match[1]) {
        const result = db.prepare("DELETE FROM entries WHERE id=?").run(Number(match[1]));
        if (result.changes) recordAction();
        return json(res, result.changes ? 200 : 404, { ok: !!result.changes });
      }
      if (match && ((req.method === "POST" && !match[1]) || (req.method === "PUT" && match[1]))) {
        const {
          category,
          name,
          email,
          amount_cents,
          currency,
          date,
          message,
          avatar,
          title,
          links,
          visible,
          position,
        } = input;
        const text = (v) => (v == null || v === "" ? null : String(v));
        if (
          !allowed.has(category) ||
          typeof name !== "string" ||
          !name.trim() ||
          name.length > 200 ||
          !Number.isSafeInteger(position) ||
          position < 0 ||
          (category === "appreciators" &&
            (!Number.isSafeInteger(amount_cents) || amount_cents < 0 || currency !== "CNY")) ||
          !Array.isArray(links) ||
          links.some(
            (l) =>
              !l ||
              typeof l.icon !== "string" ||
              typeof l.link !== "string" ||
              !/^https:\/\//.test(l.link),
          )
        )
          return json(res, 400, { error: "请检查名称、排序、金额和链接" });
        if (
          avatar &&
          !(avatar.startsWith("/") && !avatar.startsWith("//")) &&
          !/^https:\/\//.test(avatar)
        )
          return json(res, 400, { error: "头像必须是站内路径或 HTTPS 地址" });
        const values = [
          category,
          position,
          name.trim(),
          text(email),
          category === "appreciators" ? amount_cents : null,
          category === "appreciators" ? "CNY" : null,
          text(date),
          text(message),
          text(avatar),
          text(title),
          JSON.stringify(links),
          visible ? 1 : 0,
        ];
        if (match[1]) {
          const result = db
            .prepare(
              "UPDATE entries SET category=?,position=?,name=?,email=?,amount_cents=?,currency=?,date=?,message=?,avatar=?,title=?,links=?,visible=? WHERE id=?",
            )
            .run(...values, Number(match[1]));
          if (result.changes) recordAction();
          return json(res, result.changes ? 200 : 404, { ok: !!result.changes });
        }
        const result = db
          .prepare(
            "INSERT INTO entries(category,position,name,email,amount_cents,currency,date,message,avatar,title,links,visible) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
          )
          .run(...values);
        recordAction();
        return json(res, 201, { id: result.lastInsertRowid });
      }
      return json(res, 404, { error: "接口不存在" });
    }
    if (req.method !== "GET") return json(res, 405, { error: "不支持的请求" });
    const requested = resolve(staticDir, `.${decodeURIComponent(path)}`);
    if (!requested.startsWith(staticDir + sep) && requested !== staticDir)
      return json(res, 403, { error: "禁止访问" });
    const file =
      existsSync(requested) && extname(requested) ? requested : resolve(staticDir, "index.html");
    if (!existsSync(file)) return json(res, 404, { error: "请先构建前端" });
    const mime = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript; charset=utf-8",
      ".css": "text/css; charset=utf-8",
      ".svg": "image/svg+xml",
    };
    res.writeHead(200, {
      "Content-Type": mime[extname(file)] || "application/octet-stream",
      "Cache-Control": "private, no-store",
      "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'none'",
      "Referrer-Policy": "same-origin",
      "X-Content-Type-Options": "nosniff",
    });
    res.end(readFileSync(file));
  } catch (e) {
    if (!res.headersSent && e instanceof AccessUnavailable)
      json(res, 503, { error: "暂时无法复核身份，请稍后重试" }, { "Retry-After": "5" });
    else if (!res.headersSent) json(res, 500, { error: "服务器错误" });
    else res.end();
  }
});
server.listen(Number(process.env.PORT || 3000), process.env.HOST || "127.0.0.1", () =>
  console.log("Community service listening"),
);
