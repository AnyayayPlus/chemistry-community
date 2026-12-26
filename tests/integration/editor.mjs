import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { accounts } from "../../server/accounts.mjs";
import { editorContributions } from "../../server/editor-contributions.mjs";
import { approve, pending } from "../support/community.mjs";
import { serveCommunity } from "../support/http.mjs";
import { testIssuer } from "../support/issuer.mjs";

const notes = fileURLToPath(new URL("../../../Chemistry-Note/", import.meta.url));
const deps = join(notes, "node_modules");
const { chromium } = await import(join(deps, "playwright/index.mjs"));
const { createRepositoryHandler } = await import(
  join(deps, "vitepress-inline-editor/dist/server/index.js")
);
const { contributionOptions, serveRequest } = await import(
  join(deps, "vitepress-inline-editor/bin/http.mjs")
);
const path = "08 章节/05 实验.md",
  revision = "a".repeat(40),
  blob = "b".repeat(40);
const markdown = "# 实验\n\n一行原文。\n";
const repository = "test/notes",
  branch = "main";
const secret = () => randomBytes(32).toString("base64url");

async function localSite(t) {
  const host = createServer();
  host.listen(0, "127.0.0.1");
  await once(host, "listening");
  t.after(() => {
    host.closeAllConnections();
    host.close();
  });
  return { host, origin: "http://127.0.0.1:" + host.address().port };
}

function buildSite(t, main, short) {
  const root = mkdtempSync(join(tmpdir(), "cc-editor-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const config = join(root, ".vitepress");
  mkdirSync(config);
  for (const name of ["theme", "shared"])
    cpSync(join(notes, ".vitepress", name), join(config, name), { recursive: true });
  // Substitute loopback origins only in this disposable copy. No production
  // site config, source articles, local credentials or remote content.
  const shared = join(config, "shared/site.ts");
  writeFileSync(
    shared,
    readFileSync(shared, "utf8")
      .replace(/const SITE_ORIGIN = .*?;/, `const SITE_ORIGIN = "${main}";`)
      .replace(/const SHORT_SITE_ORIGIN = .*?;/, `const SHORT_SITE_ORIGIN = "${short}";`),
  );
  symlinkSync(deps, join(root, "node_modules"), "dir");
  writeFileSync(join(root, "package.json"), JSON.stringify({ type: "module" }));
  writeFileSync(
    join(config, "config.mts"),
    `
    import {withInlineEditor} from "vitepress-inline-editor/vitepress";
    export default withInlineEditor({ title: "化学测试", themeConfig: { outline: false } },
      {repoRoot: process.cwd(),include:["[0-9][0-9] */!(index).md"],revision:"${revision}"});
  `,
  );
  mkdirSync(join(root, "08 章节"));
  writeFileSync(join(root, path), markdown);
  writeFileSync(join(root, "index.md"), "# 首页");
  try {
    execFileSync(process.execPath, [join(deps, "vitepress/bin/vitepress.js"), "build"], {
      cwd: root,
      env: { PATH: process.env.PATH, HOME: root },
      stdio: "pipe",
      timeout: 90000,
    });
  } catch (error) {
    const reason = String(error.stderr).match(
      /(?:Error|error|failed to resolve)[^:\n]*:[^\n]{0,120}/,
    )?.[0];
    throw new Error(
      "Isolated article build failed: " + (reason ?? "check local VitePress installation"),
    );
  }
  const dist = join(config, "dist");
  return (req, res) => {
    const pathname = decodeURIComponent(new URL(req.url, main).pathname);
    const file = resolve(dist, pathname === "/" ? "index.html" : "." + pathname);
    const type = {
      ".html": "text/html; charset=utf-8",
      ".js": "text/javascript",
      ".css": "text/css",
      ".json": "application/json",
      ".woff2": "font/woff2",
      ".svg": "image/svg+xml",
    }[extname(file)];
    try {
      if (!file.startsWith(dist + sep) || !type) throw new Error();
      const content = readFileSync(file);
      res.writeHead(200, { "Content-Type": type });
      res.end(content);
    } catch {
      res.writeHead(404);
      res.end();
    }
  };
}

function syntheticRepository() {
  const reviews = new Map(),
    commits = new Map();
  const store = {
    head: async (ref) => (ref === branch ? revision : commits.has(ref) ? ref : null),
    file: async () => ({ markdown, blob }),
    isAncestor: async () => true,
    message: async (ref) => "Editor-Submission: " + commits.get(ref),
    createBranch: async () => {},
    commit: async (ref, _parent, _draft, digest) => commits.set(ref, digest),
    review: async (ref) => reviews.get(ref) ?? null,
    async openReview(ref, _file, digest) {
      const review = { number: reviews.size + 1, provider: "github", url: "https://review.test/1" };
      reviews.set(ref, { ...review, digest });
      return review;
    },
  };
  async function upstream(url) {
    const parsed = new URL(url);
    if (parsed.pathname.endsWith("/files"))
      return Response.json([{ filename: path, status: "modified", changes: 1 }]);
    const ref = parsed.searchParams.get("head").split(":")[1];
    const repo = { full_name: repository };
    return Response.json([
      {
        number: reviews.get(ref).number,
        head: { ref, repo },
        base: { ref: branch, repo },
        state: "closed",
        merged_at: "2026-01-01T00:00:00Z",
      },
    ]);
  }
  return { store, reviews, upstream };
}

test("V19 · real editor, short-domain handoff, cancellation, restored diff, duplicate confirmation, public credit", async (t) => {
  const main = await localSite(t),
    short = await localSite(t);
  const article = buildSite(t, main.origin, short.origin);
  const provider = await testIssuer();
  t.after(provider.close);
  const env = {
    ...provider.environment(),
    COMMUNITY_SITE_ORIGIN: main.origin,
    ADMIN_PASSWORD: secret(),
    EDITOR_CONTRIBUTIONS_TOKEN: secret(),
    EDITOR_REPOSITORY: repository,
    EDITOR_BRANCH: branch,
  };
  const community = await serveCommunity(t, env);
  const { db } = community;
  const service = accounts(db, env);
  assert.equal(approve(db, await pending(service)), "new");
  const { store, reviews, upstream } = syntheticRepository();
  const credits = editorContributions(db, {
    repository,
    branch,
    accountsOnly: true,
    request: upstream,
  });
  const editor = createRepositoryHandler(
    {
      ...contributionOptions({
        EDITOR_REQUIRE_ACCOUNT: "true",
        EDITOR_ACCOUNT_COOKIE: "cc_reader",
        EDITOR_CONTRIBUTIONS_TOKEN: env.EDITOR_CONTRIBUTIONS_TOKEN,
        EDITOR_ACCOUNT_URL: community.origin + "/api/internal/editor-identity",
        EDITOR_CONTRIBUTIONS_URL: community.origin + "/api/internal/editor-contributions",
      }),
      origin: main.origin,
      repository,
      branch,
      include: [path],
      sessionSecret: secret(),
    },
    store,
  );
  let onMirror = 0;
  short.host.on("request", (req, res) => {
    if (/^\/api\/(editor|account)\//.test(req.url)) onMirror++;
    article(req, res);
  });
  main.host.on("request", (req, res) => {
    if (req.url.startsWith("/api/editor/")) return serveRequest(req, res, main.origin, editor);
    if (!/^\/(api\/|u\/)/.test(req.url)) return article(req, res);
    const proxy = request(
      {
        hostname: "127.0.0.1",
        port: community.port,
        method: req.method,
        path: req.url,
        headers: req.headers,
      },
      (result) => {
        res.writeHead(result.statusCode, result.headers);
        result.pipe(res);
      },
    );
    req.pipe(proxy);
  });
  const browser = await chromium.launch({
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  let expected = 0;
  for (const width of [1440, 390]) {
    const context = await browser.newContext({
      viewport: { width, height: 900 },
      serviceWorkers: "block",
    });
    await context.route("**/*", (route) =>
      [main.origin, short.origin, provider.origin].includes(new URL(route.request().url()).origin)
        ? route.continue()
        : route.abort(),
    );
    const page = await context.newPage();
    page.setDefaultTimeout(9000);
    const destination =
      encodeURI("/" + path.replace(/\.md$/, ".html")) + "?from=notes&view=1#section";
    const mainUrl = main.origin + destination;
    const button = (name) => page.getByRole("button", { name, exact: true });
    const submissions = [];
    const states = [];
    page.on("response", async (r) => {
      const path = new URL(r.url()).pathname;
      if (path === "/api/editor/submissions" || path === "/api/account/profile") {
        const code = (await r.json().catch(() => ({}))).code;
        states.push([
          path,
          r.status(),
          typeof code === "string" && /^[a-z_]{1,40}$/.test(code) ? code : "",
        ]);
      }
    });
    page.on("request", (req) => {
      if (new URL(req.url()).pathname === "/api/editor/submissions")
        submissions.push(req.postDataJSON());
    });
    if (width === 390) {
      await page.goto(short.origin + destination);
      const link = page.getByRole("link", { name: "在主站打开本页" });
      await link.waitFor();
      assert.equal(await link.getAttribute("href"), mainUrl);
      assert.equal(await button("编辑此页").count(), 0);
      assert.equal(await page.evaluate(() => typeof window.setChemistryEditor), "undefined");
      await link.click();
      await page.waitForURL(mainUrl);
    } else await page.goto(mainUrl);
    await page.waitForFunction(() => typeof window.setChemistryEditor === "function");
    await page.evaluate(() => window.setChemistryEditor(true));
    await button("编辑此页").click();
    await button("源码").click();
    await page.locator(".cm-content").fill("一行修改。");
    await button("完成编辑").click();
    assert.equal(submissions.length, 0);
    provider.settings.cancel = true;
    const cancelled = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/account/session" && r.status() === 401,
    );
    await button("确认投稿").click();
    await cancelled;
    await page.locator(".vpie-diff").waitFor();
    assert.ok((await page.locator(".vpie-diff").innerText()).includes("一行修改"));
    assert.equal(page.url(), mainUrl);
    provider.settings.cancel = false;
    const authenticated = page.waitForResponse(
      (r) => new URL(r.url()).pathname === "/api/account/session" && r.status() === 200,
    );
    await button("确认投稿").click();
    await authenticated;
    await page.locator(".vpie-diff").waitFor();
    assert.equal(page.url(), mainUrl);
    if (!expected) await page.getByLabel("公开署名").fill("投稿人");
    await button("确认投稿").click();
    const profile = page.getByRole("link", { name: "我的主页" });
    await profile.waitFor().catch(() => {
      throw new Error("Profile link unavailable at " + width + " " + JSON.stringify(states));
    });
    assert.ok(
      submissions.length === 3 &&
        submissions.every((d) => d.submissionId === submissions[0].submissionId),
    );
    const replay = await page.evaluate(
      async (draft) =>
        (
          await fetch("/api/editor/submissions", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(draft),
          })
        ).status,
      submissions[0],
    );
    assert.equal(replay, 200);
    expected++;
    assert.equal(reviews.size, expected);
    assert.equal(db.prepare("SELECT count(*) AS n FROM editor_contributions").get().n, expected);
    await credits.sync();
    assert.equal(credits.list(path)[0]?.contributions, expected);
    await profile.click();
    await page.getByText("投稿人", { exact: true }).waitFor();
    assert.ok((await page.locator("body").innerText()).includes("实验"));
    assert.ok(!(await page.content()).includes(provider.identity.email));
    await page.goto(mainUrl);
    await page.locator(".cc-editor-credits:visible").getByText("投稿人", { exact: true }).waitFor();
    const pub = await fetch(
      main.origin + "/api/public/editor-contributors?path=" + encodeURIComponent(path),
    );
    assert.ok(!(await pub.text()).includes(provider.identity.email));
    if (width === 390) {
      await page.goto(main.origin + "/api/account/submissions");
      await page.getByLabel("公开署名").fill("投稿人甲");
      await button("保存署名").click();
      await page.waitForURL(main.origin + "/api/account/submissions");
      await page.locator('input[value="投稿人甲"]').waitFor();
      await button("退出本站").click();
      await page.waitForURL(main.origin + "/");
      assert.equal((await context.request.get(main.origin + "/api/account/session")).status(), 401);
    }
    await context.close();
  }
  assert.equal(onMirror, 0);
});
