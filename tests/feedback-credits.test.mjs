import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { FEEDBACK_CREDIT_PATH, feedbackCredits } from "../server/feedback-credits.mjs";
import { ingress } from "../server/ingress.mjs";
import { serveCommunity } from "./support/http.mjs";

const repo = "AnyayayPlus/Chemistry-Note";
const path = "/03 分子空间结构与物质性质/01 价层电子对互斥模型.html";
const file = path.slice(1, -5) + ".md";
const token = randomBytes(32).toString("base64url");
const mergedAt = "2026-12-31T02:00:00Z";
const time = Date.parse("2026-12-30T13:00:00Z");
const ref = { repo: { full_name: repo }, ref: "master" };
const pull = (pr, id, changes = {}) => ({
  number: pr,
  merged: true,
  merged_at: mergedAt,
  merge_commit_sha: "a".repeat(40),
  base: ref,
  body: "教材核验\nWaline-Feedback: " + id,
  ...changes,
});
const comment = (id, name, extras = {}) => ({
  objectId: id,
  nick: name,
  url: path,
  time,
  status: "approved",
  comment: "<p>这里有一个笔误</p>",
  children: [],
  ...extras,
});
const requestBody = (commentId, pr, rootId = commentId) => ({ commentId, rootId, path, pr });

function harness(t) {
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  db.exec(`CREATE TABLE entries(id INTEGER PRIMARY KEY, category TEXT NOT NULL,
    position INTEGER NOT NULL, name TEXT NOT NULL,email TEXT,amount_cents INTEGER,currency TEXT,
    date TEXT,message TEXT,avatar TEXT,title TEXT,links TEXT,visible INTEGER NOT NULL DEFAULT 1)`);
  const comments = new Map();
  const pulls = new Map();
  const changes = new Map();
  let count = 0;
  const request = async (url, options) => {
    count++;
    assert.equal(options.redirect, "error");
    assert.ok(options.signal instanceof AbortSignal);
    const parsed = new URL(url);
    if (parsed.origin === "https://comment-chemistry-note.seeridia.top") {
      assert.equal(parsed.pathname, "/api/comment");
      assert.equal(parsed.searchParams.get("path"), path);
      assert.equal(options.headers.Origin, "https://chemistry-note.seeridia.top");
      assert.equal(options.headers.Authorization, undefined);
      const root = comments.get(Number(parsed.searchParams.get("ids")));
      return Response.json({ errno: 0, data: { data: root ? [root] : [] } });
    }
    assert.equal(parsed.origin, "https://api.github.com");
    assert.equal(options.headers.Authorization, "Bearer readonly-test-token");
    const match = parsed.pathname.match(
      /^\/repos\/AnyayayPlus\/Chemistry-Note\/pulls\/(\d+)(\/files)?$/,
    );
    assert.ok(match);
    const id = Number(match[1]);
    if (!match[2])
      return pulls.has(id) ? Response.json(pulls.get(id)) : new Response("", { status: 404 });
    return Response.json(changes.get(id) ?? [{ filename: file, status: "modified", changes: 2 }]);
  };
  const service = feedbackCredits(db, { token, githubToken: "readonly-test-token", request });
  return {
    db,
    comments,
    pulls,
    changes,
    service,
    calls: () => count,
    add(id, name, pr = id, extras = {}, prExtras = {}) {
      comments.set(id, comment(id, name, extras));
      pulls.set(pr, pull(pr, id, prExtras));
      return requestBody(id, pr);
    },
    rows: () => db.prepare("SELECT * FROM entries ORDER BY category,position,id").all(),
  };
}

test("named, approved original feedback earns append-only credit after its article PR merges", async (t) => {
  const h = harness(t);
  assert.equal(h.service.authorized(), false);
  assert.equal(h.service.authorized("Bearer wrong"), false);
  assert.equal(h.service.authorized("Bearer " + token), true);
  h.db
    .prepare(
      "INSERT INTO entries(category,position,name,email,links) VALUES('feedbackers',7,'原有读者','private@example.test','[]')",
    )
    .run();
  h.db.exec("INSERT INTO entries(category,position,name,links) VALUES('members',20,'共建者','[]')");
  const input = h.add(1, "  读者甲  ", 101, { user_id: 42 });
  assert.deepEqual(await h.service.record(input), {
    status: 201,
    body: { ok: true, result: "registered" },
  });
  const rows = h.rows();
  const added = rows.find((r) => r.name === "读者甲");
  assert.equal(added.position, 8);
  assert.equal(added.visible, 1);
  assert.equal(added.category, "feedbackers");
  assert.equal(added.email, null);
  assert.equal(added.title, null);
  assert.equal(added.links, "[]");
  const audit = h.db.prepare("SELECT * FROM feedback_credits WHERE comment_id=1").get();
  assert.equal(audit.pr, 101);
  assert.equal(audit.waline_user_id, "42");
  assert.equal(audit.merge_sha, "a".repeat(40));
  assert.equal(audit.entry_id, added.id);
  const before = h.calls();
  assert.equal((await h.service.record(input)).body.result, "already_recorded");
  assert.equal(h.calls(), before, "retries do not call upstream or insert duplicate entries");
  assert.equal((await h.service.record({ ...input, pr: 102 })).status, 409);
  assert.equal(h.rows().length, 3);
});

test("deduplicate stable user ID and normalized name; respect hidden, renamed and deleted entries", async (t) => {
  const h = harness(t);
  h.db
    .prepare(
      "INSERT INTO entries(category,position,name,visible,links) VALUES('feedbackers',0,'Hidden',0,'[]')",
    )
    .run();
  assert.equal((await h.service.record(h.add(10, "hidden"))).status, 200);
  assert.equal(h.rows().length, 1);
  assert.equal(h.rows()[0].visible, 0);
  assert.equal((await h.service.record(h.add(11, "小林", 11, { user_id: 100 }))).status, 201);
  assert.equal((await h.service.record(h.add(12, "小林同学", 12, { user_id: 100 }))).status, 200);
  const row = h.rows().find((x) => x.name === "小林");
  h.db.prepare("DELETE FROM entries WHERE id=?").run(row.id);
  assert.equal((await h.service.record(h.add(13, "改名", 13, { user_id: 100 }))).status, 200);
  assert.equal((await h.service.record(h.add(14, "小林"))).status, 200);
  assert.equal(h.rows().length, 1);
  // A named visitor need not have a login. Multiple reports are independently audited.
  const results = await Promise.all([
    h.service.record(h.add(15, "Alice")),
    h.service.record(h.add(16, "ＡＬＩＣＥ")),
  ]);
  assert.deepEqual(
    results.map((x) => x.status).sort((a, b) => a - b),
    [200, 201],
  );
  assert.equal(h.rows().length, 2);
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM feedback_credits").get().n, 7);
});

test("nested public reply may earn credit but anonymous, bot, opted-out and non-public comments may not", async (t) => {
  const h = harness(t);
  h.comments.set(
    20,
    comment(20, "原作者", {
      children: [comment(21, "读者乙", { pid: 20, rid: 20, user_id: 87 })],
    }),
  );
  h.pulls.set(50, pull(50, 21));
  assert.equal((await h.service.record(requestBody(21, 50, 20))).status, 201);
  assert.equal(h.rows()[0].name, "读者乙");
  assert.equal((await h.service.record(requestBody(21, 50, 21))).status, 409);
  for (const [id, nick, extras] of [
    [22, "", {}],
    [23, "匿名", {}],
    [24, "Ａｎｏｎｙｍｏｕｓ", {}],
    [25, "游客", {}],
    [26, "dot · AI 维护助手", {}],
    [27, "改名后的机器人", { user_id: 65 }],
    [28, "用户", { status: "waiting" }],
    [29, "用户", { status: "spam" }],
    [30, "用户", { comment: "<p>请勿署名，谢谢。</p>" }],
    [31, "private@example.test", {}],
    [32, "13812345678", {}],
    [33, "<img src=x>", {}],
    [34, "用户", { time: null }],
    [35, "用户", { url: "/other.html" }],
  ]) {
    assert.equal(
      (await h.service.record(h.add(id, nick, id + 100, extras))).status,
      422,
      "ineligible id " + JSON.stringify(id),
    );
  }
  assert.equal(h.rows().length, 1);
});

test("reject invalid input and unrelated/unmerged PRs; never insert on upstream failure", async (t) => {
  const h = harness(t);
  const input = h.add(40, "读者");
  const start = h.calls();
  for (const bad of [
    null,
    [],
    { ...input, name: "注入" },
    { ...input, category: "appreciators" },
    { ...input, path: "//other.test/x.html" },
    { ...input, path: "/../secret.html" },
    { ...input, path: "/%2e%2e/secret.html" },
    { ...input, path: "/x.html?bad=x" },
    { ...input, path: "/x.md" },
    { ...input, pr: "40" },
    { ...input, commentId: -1 },
  ])
    assert.equal((await h.service.record(bad)).status, 422);
  assert.equal(h.calls(), start);
  const variants = [
    { merged: false },
    { merged_at: "2026-01-01T00:00:00Z" },
    { merge_commit_sha: "none" },
    { base: { ...ref, ref: "test/page-editor" } },
    { base: { ...ref, repo: { full_name: "Other/Repo" } } },
    { body: "Waline-Feedback: 400" },
    { body: "unrelated" },
  ];
  for (const v of variants) {
    h.pulls.set(40, pull(40, 40, v));
    assert.equal((await h.service.record(input)).status, 409);
  }
  h.pulls.set(40, pull(40, 40));
  for (const files of [
    [{ filename: "README.md", status: "modified", changes: 3 }],
    [{ filename: file, status: "removed", changes: 3 }],
    [{ filename: file, status: "modified", changes: 0 }],
  ]) {
    h.changes.set(40, files);
    assert.equal((await h.service.record(input)).status, 409);
  }
  h.pulls.delete(40);
  assert.equal((await h.service.record(input)).status, 503);
  assert.equal(h.rows().length, 0);
  assert.equal(h.db.prepare("SELECT COUNT(*) n FROM feedback_credits").get().n, 0);
});

test("a comment may concern another chapter or figure only when its exact source path is linked and changed", async (t) => {
  const h = harness(t);
  const input = h.add(60, "反馈页读者", 61);
  const sourcePath = "02 微粒间作用力与物质性质/images/晶胞.svg";
  const explicit = { ...input, sourcePath };
  h.changes.set(61, [{ filename: sourcePath, status: "modified", changes: 4 }]);
  // The bare ID marker cannot authorize credit for an unrelated file.
  assert.equal((await h.service.record(explicit)).status, 409);
  h.pulls.set(61, pull(61, 60, { body: "Waline-Feedback: 60 | " + sourcePath }));
  assert.equal((await h.service.record({ ...explicit, sourcePath: "../secret.md" })).status, 422);
  assert.equal(
    (await h.service.record({ ...explicit, sourcePath: "server/index.mjs" })).status,
    422,
  );
  assert.equal((await h.service.record(explicit)).status, 201);
  assert.equal(
    h.db.prepare("SELECT source_path FROM feedback_credits WHERE comment_id=60").get().source_path,
    sourcePath,
  );
  assert.equal((await h.service.record(explicit)).status, 200);
  assert.equal((await h.service.record(input)).status, 409);
});

test("new route is disabled without a distinct service token and isolated host", () => {
  const base = {
    COMMUNITY_SITE_ORIGIN: "https://reader.example.test",
    COMMUNITY_ADMIN_ORIGIN: "https://admin.example.test",
    COMMUNITY_EDITOR_HOST: "editor.example.test",
    ADMIN_PASSWORD: "local-password-strong",
    EDITOR_CONTRIBUTIONS_TOKEN: token,
  };
  const req = {
    method: "POST",
    headers: { host: "feedback.example.test" },
    socket: { remoteAddress: "192.0.2.1" },
  };
  assert.equal(ingress(base, {}, true).allowed(req, FEEDBACK_CREDIT_PATH), false);
  assert.throws(() => ingress({ ...base, FEEDBACK_CREDITS_TOKEN: token }, {}, true));
  for (const invalid of ["reader.example.test", "admin.example.test", "editor.example.test"]) {
    assert.throws(() =>
      ingress(
        {
          ...base,
          COMMUNITY_FEEDBACK_HOST: invalid,
          FEEDBACK_CREDITS_TOKEN: randomBytes(32).toString("base64url"),
        },
        {},
        true,
      ),
    );
  }
  const config = {
    ...base,
    COMMUNITY_FEEDBACK_HOST: req.headers.host,
    FEEDBACK_CREDITS_TOKEN: token,
  };
  assert.throws(() => ingress(config, {}, true), "editor token cannot be reused");
  assert.throws(() => ingress({ ...config, FEEDBACK_CREDITS_TOKEN: "short" }, {}, true));
  const boundary = ingress(
    { ...config, FEEDBACK_CREDITS_TOKEN: randomBytes(32).toString("base64url") },
    {},
    true,
  );
  assert.equal(boundary.allowed(req, FEEDBACK_CREDIT_PATH), true);
  assert.equal(boundary.allowed(req, "/api/entries"), false);
  assert.equal(boundary.allowed(req, "/api/internal/editor-contributions"), false);
  assert.equal(boundary.allowed(req, "/api/account/login"), false);
  assert.equal(boundary.allowed({ ...req, method: "GET" }, FEEDBACK_CREDIT_PATH), false);
  assert.equal(
    boundary.allowed(
      { ...req, headers: { ...req.headers, origin: "https://reader.example.test" } },
      FEEDBACK_CREDIT_PATH,
    ),
    false,
  );
  assert.equal(
    boundary.allowed(
      { ...req, headers: { ...req.headers, cookie: "test=x" } },
      FEEDBACK_CREDIT_PATH,
    ),
    false,
  );
  assert.equal(
    boundary.allowed({ ...req, headers: { host: "admin.example.test" } }, FEEDBACK_CREDIT_PATH),
    false,
  );
});

test("HTTP service checks its narrow token before processing and keeps public roster and admin unchanged", async (t) => {
  const secret = randomBytes(32).toString("hex");
  const editorToken = randomBytes(32).toString("hex");
  const { send, origin, db } = await serveCommunity(t, {
    ADMIN_PASSWORD: secret,
    EDITOR_CONTRIBUTIONS_TOKEN: editorToken,
    COMMUNITY_EDITOR_HOST: "editor.example.test",
    COMMUNITY_FEEDBACK_HOST: "feedback.example.test",
    FEEDBACK_CREDITS_TOKEN: token,
  });
  const host = "https://feedback.example.test";
  const post = (site, path, authorization, extra = {}, body = "{}") =>
    send(site, path, {
      method: "POST",
      headers: { "content-type": "application/json", authorization, ...extra },
      body,
    });
  assert.equal((await post(host, FEEDBACK_CREDIT_PATH, "")).status, 403);
  assert.equal((await post(host, FEEDBACK_CREDIT_PATH, "Bearer " + editorToken)).status, 403);
  assert.equal((await post(origin, FEEDBACK_CREDIT_PATH, "Bearer " + token)).status, 403);
  assert.equal((await post(host, "/api/entries", "Bearer " + token)).status, 403);
  assert.equal(
    (await post(host, "/api/internal/editor-contributions", "Bearer " + token)).status,
    403,
  );
  assert.equal((await post(host, FEEDBACK_CREDIT_PATH, "Bearer " + token, { origin })).status, 403);
  assert.equal(
    (await post(host, FEEDBACK_CREDIT_PATH, "Bearer " + token, { cookie: "x=y" })).status,
    403,
  );
  assert.equal((await post(host, FEEDBACK_CREDIT_PATH, "Bearer " + token, {}, "{")).status, 400);
  const bad = await post(host, FEEDBACK_CREDIT_PATH, "Bearer " + token);
  assert.equal(bad.status, 422);
  assert.equal(bad.headers["cache-control"], "private, no-store");
  assert.equal(
    (await post(host, FEEDBACK_CREDIT_PATH, "Bearer " + token, {}, "x".repeat(4097))).status,
    413,
  );
  assert.equal((await send(origin, "/api/entries")).status, 401);
  const pub = await fetch(origin + "/api/public");
  assert.deepEqual(await pub.json(), { members: [], feedbackers: [], appreciators: [] });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM feedback_credits").get().n, 0);
});
