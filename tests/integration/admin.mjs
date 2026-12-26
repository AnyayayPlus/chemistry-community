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
  let extraPages = 0;
  context.on("page", () => extraPages++);
  const navigations = [];
  const visits = [];
  const visit = (origin) => {
    visits.push(origin + "/");
    return page.goto(origin);
  };
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) navigations.push(frame.url());
  });
  const inPlace = () => {
    assert.equal(extraPages, 0);
    assert.deepEqual(navigations, visits);
  };
  const responses = [];
  context.on("response", (response) => {
    const path = new URL(response.url()).pathname;
    if (path.startsWith("/api/") || path === "/") responses.push([path, response.status()]);
  });
  page.setDefaultTimeout(6000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const sso = button("使用 SEER 登录");
  const phase = (name) => page.locator(`[data-phase="${name}"]`).waitFor();
  const iframe = page.locator('iframe[title="SEER 登录"]');
  const attempts = new Set();
  const attemptOf = (response) => {
    const req = response.request();
    assert.equal(req.method(), "POST");
    assert.equal(req.headers().origin, new URL(page.url()).origin);
    assert.match(req.headers()["content-type"], /^application\/x-www-form-urlencoded(?:;|$)/);
    assert.match(req.postData(), /^attempt=[a-f0-9]{32}$/);
    return new URLSearchParams(req.postData()).get("attempt");
  };
  const startFrame = async (trigger = sso) => {
    const endpoint = new URL(page.url()).origin + base;
    const [start] = await Promise.all([page.waitForResponse(endpoint + "frame"), trigger.click()]);
    assert.equal(start.status(), 303);
    assert.notEqual(start.frame(), page.mainFrame());
    const target = new URL(start.headers().location);
    assert.equal(target.origin + target.pathname, provider.issuer + "/oauth2/authorize");
    const id = attemptOf(start);
    assert.equal(attempts.has(id), false);
    attempts.add(id);
    inPlace();
    return id;
  };
  const frameResult = async (status, trigger = sso) => {
    const endpoint = new URL(page.url()).origin + base;
    const [callback, pickup, id] = await Promise.all([
      page.waitForResponse((res) => {
        const url = new URL(res.url());
        return url.origin + url.pathname === endpoint + "callback";
      }),
      page.waitForResponse(endpoint + "complete"),
      startFrame(trigger),
    ]);
    assert.equal(callback.status(), 200);
    assert.notEqual(callback.frame(), page.mainFrame());
    assert.match(callback.headers()["content-security-policy"], /frame-ancestors 'self'/);
    assert.doesNotMatch(await callback.text(), /<script/i);
    assert.equal(pickup.status(), status);
    assert.equal(attemptOf(pickup), id);
    assert.equal(pickup.frame(), page.mainFrame());
    await iframe.waitFor({ state: "detached" });
    inPlace();
    return pickup.json();
  };
  const review = async (database) => {
    const result = await frameResult(403);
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
  await visit(enrollment.origin);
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
  await visit(admin.origin);
  await sso.waitFor();
  assert.equal(await page.locator("input[type=password]").count(), 0);
  assert.equal(await page.getByText(/当前仅登记账号/).count(), 0);
  const logo = await sso.evaluate(async (button) => {
    const style = getComputedStyle(button, "::before");
    const image = new Image();
    image.src = style.maskImage.match(/^url\("(.+)"\)$/)[1];
    await image.decode();
    const asset = await fetch(image.src);
    const digest = await crypto.subtle.digest("SHA-256", await asset.arrayBuffer());
    return {
      artwork: Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(""),
      size: [style.width, style.height],
      mask: [style.maskPosition, style.maskSize, style.maskRepeat],
      color: style.backgroundColor,
      gap: getComputedStyle(button).columnGap,
    };
  });
  assert.deepEqual(logo, {
    // Figma 0:5, including the original transparent margins.
    artwork: "fc2295c3c81cb9a52842301026f78ccc110110a552b542a47ac9241ee6f3baab",
    size: ["22px", "22px"],
    mask: ["50% 50%", "contain", "no-repeat"],
    color: "rgb(255, 255, 255)",
    gap: "10px",
  });
  await fits();
  // The host survives the entire authorization round trip, including denial and retry.
  await page.evaluate(() => {
    window.hostLoaded = true;
  });
  // Obtain the pending reference before linking the local account.
  assert.equal(approve(db, await review(db), "admin", ownerOf(db, owner.id)), "linked");
  provider.settings.cancel = true;
  assert.deepEqual(await frameResult(403, button("核验后重新登录")), { error: "access_denied" });
  await phase("denied");
  provider.settings.cancel = false;
  provider.settings.group = false;
  assert.deepEqual(await frameResult(403), { error: "access_denied" });
  await phase("denied");
  provider.settings.group = true;
  provider.settings.exchangeStatus = 503;
  assert.deepEqual(await frameResult(503), { error: "verification_unavailable" });
  await phase("unavailable");
  provider.settings.exchangeStatus = undefined;

  // Hold a real cross-origin authorization page. Only the callback can start pickup.
  provider.settings.holdAuthorization = true;
  await page.setViewportSize({ width: 375, height: 812 });
  const held = page.frameLocator('iframe[title="SEER 登录"]').getByText("SEER");
  const flows = () => db.prepare("SELECT count(*) AS n FROM community_sdk_logins").get().n;
  const pending = await startFrame();
  await held.waitFor();
  await fits();
  assert.ok(
    await iframe.evaluate((element) => element.offsetWidth === element.parentElement.clientWidth),
  );
  assert.equal(await iframe.getAttribute("sandbox"), "allow-scripts allow-forms allow-same-origin");
  assert.equal(
    await iframe.getAttribute("name"),
    await page.locator("form").getAttribute("target"),
  );
  assert.ok(!(await iframe.getAttribute("name")).includes(pending));
  assert.equal(flows(), 1);
  const before = responses.length;
  const resize = (
    height,
    source = true,
    origin = "https://id-embed.seeridia.link",
    type = "seer.frame",
  ) =>
    iframe.evaluate(
      (element, args) => {
        window.dispatchEvent(
          new MessageEvent("message", {
            source: args.source ? element.contentWindow : window,
            origin: args.origin,
            data: { type: args.type, height: args.height },
          }),
        );
      },
      { height, source, origin, type },
    );
  await resize(180);
  await page.waitForFunction(() => document.querySelector("iframe").offsetHeight === 180);
  await resize(179);
  await resize(461);
  await resize("320");
  await resize(320, false);
  await resize(320, true, provider.origin);
  await resize(320, true, undefined, "authenticated");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  await held.waitFor();
  assert.equal(await iframe.evaluate((element) => element.offsetHeight), 180);
  await resize(460);
  await page.waitForFunction(() => document.querySelector("iframe").offsetHeight === 460);
  assert.deepEqual(responses.slice(before), []);
  const [cancelled] = await Promise.all([
    page.waitForResponse(admin.origin + base + "cancel"),
    button("取消登录").click(),
  ]);
  assert.equal(cancelled.status(), 204);
  assert.equal(attemptOf(cancelled), pending);
  await phase("cancelled");
  assert.equal(await iframe.count(), 0);
  assert.equal(flows(), 0);
  const leaving = await startFrame();
  await held.waitFor();
  const beforeLeave = responses.length;
  const [discarded] = await Promise.all([
    page.waitForResponse(admin.origin + base + "cancel"),
    page.evaluate(() => {
      window.dispatchEvent(new PageTransitionEvent("pagehide"));
      window.dispatchEvent(new PageTransitionEvent("pagehide"));
    }),
  ]);
  assert.equal(attemptOf(discarded), leaving);
  await phase("cancelled");
  assert.deepEqual(responses.slice(beforeLeave), [[base + "cancel", 204]]);
  assert.equal(flows(), 0);
  await page.clock.install();
  const retry = await startFrame();
  await held.waitFor();
  const [expired] = await Promise.all([
    page.waitForResponse(admin.origin + base + "cancel"),
    page.clock.fastForward(180_001),
  ]);
  assert.equal(attemptOf(expired), retry);
  await phase("expired");
  assert.equal(flows(), 0);
  inPlace();
  await page.setViewportSize({ width: 1440, height: 900 });
  provider.settings.holdAuthorization = false;
  // A successful exchange is insufficient if the grant is denied at pickup.
  provider.settings.check = (send) => send({}, 403);
  assert.deepEqual(await frameResult(403), { error: "access_denied" });
  await phase("denied");
  assert.equal(await page.evaluate(async () => (await fetch("/api/entries")).status), 401);
  provider.settings.check = null;
  // Hold the SDK read across cancellation and a second pickup. Even for the same
  // user, the first confirmation must not admit the second attempt.
  const sessionUrl = admin.origin + base + "session";
  const delayed = Promise.withResolvers();
  await page.route(sessionUrl, (route) => delayed.resolve(route), { times: 1 });
  const [firstPickup] = await Promise.all([frameResult(200), page.waitForRequest(sessionUrl)]);
  await phase("checking");
  const pendingRead = await delayed.promise;
  const firstSession = await pendingRead.fetch();
  assert.deepEqual(await firstSession.json(), firstPickup);
  const [abandoned] = await Promise.all([
    page.waitForResponse(admin.origin + base + "cancel"),
    button("取消登录").click(),
  ]);
  assert.equal(abandoned.status(), 204);
  await phase("cancelled");
  assert.equal(await page.evaluate(async () => (await fetch("/api/entries")).status), 401);
  const checks = provider.settings.checks;
  const success = await frameResult(200);
  await phase("checking");
  assert.equal(await button("添加赞助者").count(), 0);
  const [confirmed] = await Promise.all([
    page.waitForResponse(
      (response) => response.url() === sessionUrl && response.request() !== pendingRead.request(),
    ),
    pendingRead.fulfill({ response: firstSession }),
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
  // A valid pickup cannot admit a different session or resurrect the revoked editor.
  await page.route(
    admin.origin + base + "session",
    (route) =>
      route.fulfill({
        json: { status: "authenticated", user: { id: "other", displayName: "Other" } },
      }),
    { times: 1 },
  );
  const beforeRetry = responses.length;
  assert.deepEqual(await frameResult(200), success);
  await phase("unconfirmed");
  await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
  assert.equal(await button("退出").count(), 0);
  assert.equal(
    responses.slice(beforeRetry).some(([path]) => path === "/api/entries"),
    false,
  );
  await fits();
  await button("重新确认登录状态").click();
  await button("退出").waitFor();
  assert.equal(await page.evaluate(() => window.hostLoaded), true);
  inPlace();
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
  inPlace();
  await visit(recovery.origin);
  await page.getByLabel("管理员恢复密码").waitFor();
  assert.equal(await sso.count(), 0);
  await page.getByLabel("管理员恢复密码").fill(password);
  await button("登录").click();
  await button("退出").waitFor();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await button("退出").click();
  await button("登录").waitFor();
  inPlace();
});
