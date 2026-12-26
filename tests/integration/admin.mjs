import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { accounts } from "../../server/accounts.mjs";
import { approve, ownerOf, registerReader } from "../support/community.mjs";
import { serveCommunity } from "../support/http.mjs";
import { testIssuer } from "../support/issuer.mjs";

const base = "/api/admin/oidc/";
const random = () => randomBytes(32).toString("hex");
function build(t) {
  const app = fileURLToPath(new URL("../../", import.meta.url));
  const root = mkdtempSync(join(tmpdir(), "cc-frontend-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  // CI has just built the production bundle from a clean checkout. Test that
  // exact output, independent of the runner's pnpm store location.
  if (process.env.CC_TEST_BUILT === "1") {
    cpSync(join(app, "dist"), join(root, "dist"), { recursive: true });
    return root;
  }
  for (const file of [
    "src",
    "public",
    "package.json",
    "tsconfig.json",
    "tsconfig.app.json",
    "tsconfig.node.json",
    "vite.config.ts",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "index.html",
  ]) {
    cpSync(join(app, file), join(root, file), { recursive: true });
  }
  const options = {
    cwd: root,
    stdio: "pipe",
    timeout: 60000,
    env: { HOME: root, PATH: process.env.PATH, CI: "true", npm_config_offline: "true" },
  };
  // Resolve the published SDK packages from the frozen lockfile in an empty consumer.
  // Use the developer's offline package store, never the app's env or database.
  execFileSync("pnpm", ["install", "--offline", "--frozen-lockfile", "--ignore-scripts"], {
    ...options,
    env: { ...options.env, HOME: process.env.HOME },
  });
  execFileSync(join(root, "node_modules/.bin/tsc"), ["-b"], options);
  execFileSync(join(root, "node_modules/.bin/vp"), ["build"], options);
  return root;
}

async function gateway(t) {
  const proxy = createServer();
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  t.after(() => {
    proxy.closeAllConnections();
    proxy.close();
  });
  return { proxy, origin: "http://127.0.0.1:" + proxy.address().port };
}

test("V20 · isolated admin production bundle, private SSO, transient failure, revocation, recovery", async (t) => {
  const root = build(t);
  const provider = await testIssuer();
  t.after(provider.close);
  const admin = await gateway(t),
    enrollment = await gateway(t),
    recovery = await gateway(t);
  const proof = random(),
    password = random();
  const env = {
    ...provider.environment(),
    ...provider.environment("admin"),
    COMMUNITY_ADMIN_ORIGIN: admin.origin,
    COMMUNITY_RECOVERY_ORIGIN: recovery.origin,
    ADMIN_INGRESS_SECRET: proof,
    ADMIN_PASSWORD: password,
    ADMIN_OIDC_SUB: provider.identity.sub,
  };
  const { db, port, send } = await serveCommunity(t, env, root);
  const registration = await serveCommunity(
    t,
    {
      ...env,
      COMMUNITY_ADMIN_ORIGIN: enrollment.origin,
      ADMIN_OIDC_SUB: "",
      ADMIN_OIDC_ENROLL_ONLY: "true",
    },
    root,
  );
  const service = accounts(db, env);
  const owner = await service.current((await registerReader(db, service)).headers);
  // Neither a direct request nor the password recovery gateway can access SDK routes.
  assert.equal((await send(admin.origin, base + "session")).status, 403);
  assert.equal(
    (await send(recovery.origin, base + "session", { headers: { "x-community-ingress": proof } }))
      .status,
    403,
  );
  for (const { proxy } of [admin, enrollment, recovery]) {
    proxy.on("request", (req, res) => {
      const upstream = request(
        {
          hostname: "127.0.0.1",
          port: proxy === enrollment.proxy ? registration.port : port,
          path: req.url,
          method: req.method,
          headers: { ...req.headers, "x-community-ingress": proof },
        },
        (result) => {
          res.writeHead(result.statusCode, result.headers);
          result.pipe(res);
        },
      );
      req.pipe(upstream);
    });
  }
  const browser = await chromium.launch({
    args: ["--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"],
  });
  t.after(() => browser.close());
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) =>
    [admin.origin, enrollment.origin, recovery.origin, provider.origin].includes(
      new URL(route.request().url()).origin,
    )
      ? route.continue()
      : route.abort(),
  );
  const page = await context.newPage();
  const responses = [];
  context.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/api/") || path === "/") responses.push([path, response.status()]);
  });
  page.setDefaultTimeout(6000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const sso = button("使用 SEER 登录");
  const phase = (name) => page.locator(`[data-phase="${name}"]`).waitFor();
  const inPopup = async (trigger = sso) => {
    const [popup] = await Promise.all([
      context.waitForEvent("page", { timeout: 6000 }),
      trigger.click(),
    ]);
    return popup;
  };
  const popupResult = async (status, trigger = sso) => {
    const origin = new URL(page.url()).origin;
    const endpoint = origin + base;
    const [start, callback, pickup, popup] = await Promise.all([
      context.waitForEvent("response", {
        predicate: (res) => res.url() === endpoint + "login",
        timeout: 6000,
      }),
      context.waitForEvent("response", {
        predicate: (res) => res.url().startsWith(endpoint + "callback?"),
        timeout: 6000,
      }),
      // Early polls can precede either the login cookie or the completed callback.
      page.waitForResponse(
        (res) => res.url() === endpoint + "complete" && ![202, 404].includes(res.status()),
      ),
      inPopup(trigger),
    ]);
    assert.equal(start.status(), 303);
    assert.equal(callback.status(), 200);
    assert.equal(pickup.status(), status);
    assert.equal(start.request().method(), "POST");
    assert.equal(pickup.request().method(), "POST");
    const id = new URLSearchParams(start.request().postData()).get("attempt");
    assert.match(id, /^[a-f0-9]{32}$/);
    assert.deepEqual([...new URLSearchParams(pickup.request().postData())], [["attempt", id]]);
    if (!popup.isClosed()) await popup.waitForEvent("close", { timeout: 6000 });
    return pickup.json();
  };
  const review = async (database) => {
    const result = await popupResult(403);
    await phase("review");
    const { id } = database
      .prepare(
        "SELECT id FROM community_identity_reviews WHERE purpose='admin' AND status='pending'",
      )
      .get();
    assert.deepEqual(result, { status: "review", reference: id });
    assert.equal(await page.locator("code").innerText(), id);
    assert.equal(await page.evaluate(async () => (await fetch("/api/entries")).status), 401);
    assert.equal(await button("添加赞助者").count(), 0);
    assert.equal(
      (await context.cookies()).some((item) => item.name === "cc_admin"),
      false,
    );
    return id;
  };
  const fits = async () =>
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.setViewportSize({ width: 375, height: 812 });
  await page.goto(enrollment.origin);
  await page.getByText(/当前仅登记账号/).waitFor();
  await sso.waitFor();
  await fits();
  const reference = await review(registration.db);
  // A local clipboard stub avoids touching the user's actual clipboard.
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (text) => {
          window.copiedReference = text;
        },
      },
    });
  });
  await button("复制核验编号").click();
  await page.getByText(/已复制核验编号/).waitFor();
  assert.equal(await page.evaluate(() => window.copiedReference), reference);
  await page.evaluate(() => {
    navigator.clipboard.writeText = async () => {
      throw new Error("blocked");
    };
  });
  await button("复制核验编号").click();
  await page.getByText(/请手动复制/).waitFor();
  assert.equal(await page.evaluate(() => getSelection().toString()), reference);
  await button("核验后重新登录").waitFor();
  assert.equal(registration.db.prepare("SELECT count(*) AS n FROM community_sessions").get().n, 0);
  await fits();

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(admin.origin);
  await sso.waitFor();
  assert.equal(await page.locator("input[type=password]").count(), 0);
  assert.equal(await page.getByText(/当前仅登记账号/).count(), 0);
  assert.ok(
    await sso.evaluate((element) => getComputedStyle(element, "::before").maskImage !== "none"),
  );
  await fits();
  // The host survives the entire authorization round trip, including denial and retry.
  await page.evaluate(() => {
    window.hostLoaded = true;
  });
  // Obtain the real pending reference via the SDK before linking the local account.
  assert.equal(approve(db, await review(db), "admin", ownerOf(db, owner.id)), "linked");
  provider.settings.cancel = true;
  assert.deepEqual(await popupResult(403, button("核验后重新登录")), { error: "access_denied" });
  await phase("denied");
  provider.settings.cancel = false;
  provider.settings.group = false;
  assert.deepEqual(await popupResult(403), { error: "access_denied" });
  await phase("denied");
  provider.settings.group = true;
  provider.settings.exchangeStatus = 503;
  assert.deepEqual(await popupResult(503), { error: "verification_unavailable" });
  await phase("unavailable");
  provider.settings.exchangeStatus = undefined;

  // Hold the issuer open so we can check opener isolation and explicit cancellation.
  provider.settings.holdAuthorization = true;
  const held = await inPopup();
  await held.getByText("SEER").waitFor();
  assert.equal(await held.evaluate(() => window.opener === null), true);
  const flows = () => db.prepare("SELECT count(*) AS n FROM community_sdk_logins").get().n;
  assert.equal(flows(), 1);
  const [cancelled] = await Promise.all([
    page.waitForResponse(admin.origin + base + "cancel"),
    button("取消登录").click(),
  ]);
  assert.equal(cancelled.status(), 204);
  await phase("cancelled");
  assert.equal(flows(), 0);
  provider.settings.holdAuthorization = false;

  // A successful exchange is insufficient if the grant is denied at pickup.
  provider.settings.check = (send) => send({}, 403);
  assert.deepEqual(await popupResult(403), { error: "access_denied" });
  await phase("denied");
  assert.equal(await page.evaluate(async () => (await fetch("/api/entries")).status), 401);
  provider.settings.check = null;
  const checks = provider.settings.checks;
  const [confirmed, success] = await Promise.all([
    page.waitForResponse(admin.origin + base + "session"),
    popupResult(200),
  ]);
  assert.equal(success.status, "authenticated");
  assert.equal(success.user.id, owner.public_id);
  assert.equal(confirmed.status(), 200);
  assert.deepEqual(await confirmed.json(), success);
  assert.ok(
    (await context.cookies(admin.origin)).some((item) => item.name === "cc_admin" && item.httpOnly),
  );
  await button("添加赞助者")
    .click()
    .catch(() => {
      throw new Error("Missing management page " + JSON.stringify(responses));
    });
  assert.equal(await page.evaluate(() => window.hostLoaded), true);
  assert.ok(provider.settings.checks > checks);
  await page.getByLabel("名称").fill("保留输入");
  provider.settings.check = (send) => send({}, 503);
  await button("保存").click();
  await page.getByText("暂时无法复核身份，请稍后重试").waitFor();
  assert.equal(await page.getByLabel("名称").inputValue(), "保留输入");
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries").get().n, 0);
  // A failed background recheck hides data and suspends the editor. Resume only
  // after both the SDK and the protected entries endpoint confirm the same account.
  const [failure] = await Promise.all([
    page.waitForResponse(admin.origin + base + "session"),
    page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))),
  ]);
  assert.equal(failure.status(), 503);
  await phase("unavailable");
  assert.equal(await button("保存").count(), 0);
  assert.equal(await button("导出数据").count(), 0);
  provider.settings.check = null;
  await button("重新确认登录状态").click();
  assert.equal(await page.getByLabel("名称").inputValue(), "保留输入");
  const [created] = await Promise.all([
    page.waitForResponse(
      (res) => res.url() === admin.origin + "/api/entries" && res.request().method() === "POST",
    ),
    button("保存").click(),
  ]);
  assert.equal(created.status(), 201);
  const { id } = await created.json();
  const entry = admin.origin + "/api/entries/" + id;
  await page.getByText("保留输入", { exact: true }).waitFor();
  await button("编辑 保留输入").click();
  await page.getByLabel("名称").fill("已更新");
  const [updated] = await Promise.all([page.waitForResponse(entry), button("保存").click()]);
  assert.equal(updated.request().method(), "PUT");
  assert.equal(updated.status(), 200);
  await page.getByText("已更新", { exact: true }).waitFor();
  provider.settings.group = false;
  await button("导出数据").click();
  await sso.waitFor();
  assert.equal(await page.getByText("已更新", { exact: true }).count(), 0);
  assert.equal(db.prepare("SELECT name FROM entries WHERE id=?").get(id).name, "已更新");
  provider.settings.group = true;
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(() => {
    window.open = () => null;
  });
  await sso.click();
  await phase("blocked");
  await fits();
  const [redirect] = await Promise.all([
    page.waitForResponse(admin.origin + base + "login"),
    button("在当前页继续").click(),
  ]);
  assert.equal(redirect.status(), 303);
  assert.equal(new URLSearchParams(redirect.request().postData()).has("attempt"), false);
  await button("退出").waitFor();
  assert.equal(await page.evaluate(() => window.hostLoaded), undefined);
  page.once("dialog", (dialog) => dialog.accept());
  const [removed] = await Promise.all([page.waitForResponse(entry), button("删除 已更新").click()]);
  assert.equal(removed.request().method(), "DELETE");
  assert.equal(removed.status(), 200);
  await page.getByText("没有找到记录").waitFor();
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries").get().n, 0);
  const [logout] = await Promise.all([
    page.waitForResponse(admin.origin + base + "logout"),
    button("退出").click(),
  ]);
  assert.equal(logout.status(), 204);
  await sso.waitFor();
  assert.equal(await page.evaluate(async () => (await fetch("/api/entries")).status), 401);
  await page.goto(recovery.origin);
  await page.getByLabel("管理员恢复密码").waitFor();
  assert.equal(await sso.count(), 0);
  await page.getByLabel("管理员恢复密码").fill(password);
  await button("登录").click();
  await button("退出").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await button("退出").click();
  await button("登录").waitFor();
});
