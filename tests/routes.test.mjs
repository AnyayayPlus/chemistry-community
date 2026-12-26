import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { ingress } from "../server/ingress.mjs";
import { approve, ownerOf } from "./support/community.mjs";
import { serveCommunity } from "./support/http.mjs";
import { testIssuer } from "./support/issuer.mjs";

const random = () => randomBytes(32).toString("base64url");
const pair = (response) =>
  response.headers["set-cookie"]
    ?.find((line) => !line.includes("Max-Age=0;") && !line.endsWith("Max-Age=0"))
    ?.split(";")[0];

test("V20 · public and forged forwarding headers cannot reach private admin, including recovery", async (t) => {
  const issuer = await testIssuer();
  t.after(issuer.close);
  const gateway = random(),
    recoverySecret = random(),
    internal = random();
  const env = {
    ...issuer.environment(),
    ...issuer.environment("admin"),
    ADMIN_INGRESS_SECRET: gateway,
    ADMIN_PASSWORD: recoverySecret,
    EDITOR_CONTRIBUTIONS_TOKEN: internal,
    COMMUNITY_RECOVERY_ORIGIN: "http://127.0.0.1:8128",
    COMMUNITY_EDITOR_HOST: "editor.internal.test",
  };
  const { db, send } = await serveCommunity(t, env);
  const reader = env.COMMUNITY_SITE_ORIGIN,
    admin = env.COMMUNITY_ADMIN_ORIGIN,
    recovery = env.COMMUNITY_RECOVERY_ORIGIN,
    external = "https://public.example.test";
  const privateHeaders = { "x-community-ingress": gateway };
  const forged = { "x-forwarded-for": "127.0.0.1", "x-forwarded-host": new URL(admin).host };
  for (const path of [
    "/",
    "/api/entries",
    "/api/admin/login-options",
    "/api/admin/oidc/callback",
    "/api/admin/oidc/session",
    "/api/admin/oidc/login",
    "/api/admin/oidc/complete",
    "/api/login",
  ]) {
    assert.equal((await send(external, path, { headers: forged })).status, 403);
    assert.equal((await send(admin, path, { headers: forged })).status, 403);
    assert.equal((await send(reader, path, { headers: privateHeaders })).status, 403);
  }
  assert.equal((await send(external, "/api/public")).status, 200);
  assert.equal((await send(external, "/api/account/session")).status, 403);
  assert.equal(
    (await send(external, "/api/internal/editor-identity", { method: "POST" })).status,
    403,
  );
  assert.equal(
    (
      await send(admin, "/api/login", {
        method: "POST",
        headers: { ...privateHeaders, origin: admin },
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await send(admin, "/api/entries", {
        headers: { ...privateHeaders, cookie: "session=" + random() },
      })
    ).status,
    401,
  );
  const options = async (origin) =>
    JSON.parse((await send(origin, "/api/admin/login-options", { headers: privateHeaders })).text);
  assert.deepEqual(await options(admin), { sso: true, sdk: true, legacy: false });
  assert.deepEqual(await options(recovery), { sso: false, legacy: true });
  const restored = await send(recovery, "/api/login", {
    method: "POST",
    headers: { ...privateHeaders, origin: recovery },
    body: JSON.stringify({ password: recoverySecret }),
  });
  assert.equal(restored.status, 200);
  const recoveryHeaders = { ...privateHeaders, cookie: pair(restored) };
  assert.equal((await send(recovery, "/api/entries", { headers: recoveryHeaders })).status, 200);
  assert.equal((await send(admin, "/api/entries", { headers: recoveryHeaders })).status, 401);

  async function login(site) {
    const target =
      site === admin
        ? "/api/admin/oidc/login"
        : "/api/account/login?purpose=admin&returnTo=%2Flesson.html%3Fx%3D1%23here";
    const start = await send(site, target, {
      method: "POST",
      headers: {
        origin: site,
        "content-type": "application/x-www-form-urlencoded",
        ...privateHeaders,
      },
    });
    assert.equal(start.status, 303);
    const authorization = await fetch(start.headers.location, { redirect: "manual" });
    const callback = new URL(authorization.headers.get("location"));
    assert.equal(callback.origin, site);
    return send(site, callback.pathname + callback.search, {
      headers: { ...privateHeaders, cookie: pair(start) },
    });
  }
  function receipt(response) {
    assert.equal(response.status, 403);
    const id = response.text.match(/[0-9a-f-]{36}/)?.[0];
    assert.ok(id);
    return id;
  }
  assert.equal(approve(db, receipt(await login(reader))), "new");
  const readerLogin = await login(reader);
  assert.equal(readerLogin.headers.location, reader + "/lesson.html?x=1#here");
  const readerHeaders = { cookie: pair(readerLogin) };
  assert.equal(
    (await send(admin, "/api/entries", { headers: { ...privateHeaders, ...readerHeaders } }))
      .status,
    401,
  );
  assert.equal(
    (
      await send(reader, "/api/account/profile", {
        method: "POST",
        headers: {
          ...readerHeaders,
          origin: reader,
          "content-type": "application/json",
        },
        body: JSON.stringify({ name: "读者" }),
      })
    ).status,
    200,
  );
  issuer.identity.sub = env.ADMIN_OIDC_SUB;
  const owner = ownerOf(db, db.prepare("SELECT id FROM community_accounts").get().id);
  assert.equal(approve(db, receipt(await login(admin)), "admin", owner), "linked");
  const adminLogin = await login(admin);
  assert.equal(adminLogin.status, 303);
  const management = { ...privateHeaders, cookie: pair(adminLogin) };
  assert.equal((await send(admin, "/api/entries", { headers: management })).status, 200);
  assert.equal((await send(external, "/api/entries", { headers: management })).status, 403);
  assert.equal((await send(reader, "/api/account/session", { headers: management })).status, 401);
  const write = (origin) =>
    send(admin, "/api/entries", {
      method: "POST",
      headers: { ...management, origin },
      body: JSON.stringify({ name: "成员", category: "members", links: [], position: 0 }),
    });
  assert.equal((await write(reader)).status, 403);
  issuer.settings.check = (send) => send({}, 503);
  assert.equal((await write(admin)).status, 503);
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries").get().n, 0);
  issuer.settings.check = null;
  assert.equal((await write(admin)).status, 201);
  issuer.settings.group = false;
  assert.equal((await write(admin)).status, 401);
  assert.equal(db.prepare("SELECT count(*) AS n FROM entries").get().n, 1);
  assert.equal((await send(recovery, "/api/entries", { headers: recoveryHeaders })).status, 200);
  const editor = "https://editor.internal.test";
  assert.equal(
    (
      await send(external, "/api/internal/editor-identity", {
        method: "POST",
        headers: { ...readerHeaders, authorization: "Bearer " + internal },
      })
    ).status,
    403,
  );
  const identify = () =>
    send(editor, "/api/internal/editor-identity", {
      method: "POST",
      headers: { ...readerHeaders, authorization: "Bearer " + internal },
    });
  const identity = JSON.parse((await identify()).text);
  assert.equal(identity.accountId, owner.accountId);
  assert.ok(identity.email.endsWith("@submission.invalid"));
  issuer.settings.check = (send) => send({}, 403);
  const refused = await send(editor, "/api/internal/editor-contributions", {
    method: "POST",
    headers: { authorization: "Bearer " + internal },
    body: JSON.stringify({ contributor: identity }),
  });
  assert.equal(refused.status, 403);
  assert.equal((await identify()).status, 401);
  assert.equal(db.prepare("SELECT count(*) AS n FROM editor_contributions").get().n, 0);

  issuer.settings.group = true;
  issuer.settings.check = null;
  issuer.settings.releaseFail = true;
  for (const [site, subject, path, status] of [
    [admin, env.ADMIN_OIDC_SUB, "/api/logout", 200],
    [reader, "local-reader", "/api/account/logout", 303],
  ]) {
    issuer.identity.sub = subject;
    const headers = { ...privateHeaders, origin: site, cookie: pair(await login(site)) };
    const result = await send(site, path, { method: "POST", headers });
    assert.equal(result.status, status);
    assert.equal(result.headers["x-community-release"], "unconfirmed");
    assert.ok(result.headers["set-cookie"].every((item) => item.includes("Max-Age=0")));
    assert.equal(
      (await send(site, site === admin ? "/api/entries" : "/api/account/session", { headers }))
        .status,
      401,
    );
  }
});

test("callback separates identity denial, unavailable admission and internal failures", async (t) => {
  const issuer = await testIssuer();
  t.after(issuer.close);
  const env = { ...issuer.environment(), ...issuer.environment("admin") };
  const { db, send } = await serveCommunity(t, env);
  const site = env.COMMUNITY_SITE_ORIGIN;
  const callback = async () => {
    const start = await send(site, "/api/account/login?returnTo=%2Flesson.html", {
      method: "POST",
      headers: { origin: site },
    });
    assert.equal(start.status, 303);
    const response = await fetch(start.headers.location, { redirect: "manual" });
    const url = new URL(response.headers.get("location"));
    return send(site, url.pathname + url.search, { headers: { cookie: pair(start) } });
  };
  assert.equal((await send(site, "/api/account/oidc/callback")).status, 403);
  issuer.settings.claims = { nonce: "different" };
  assert.equal((await callback()).status, 403);
  issuer.settings.claims = {};
  issuer.settings.exchangeStatus = 403;
  assert.equal((await callback()).status, 403);
  issuer.settings.exchangeStatus = 503;
  assert.equal((await callback()).status, 503);
  issuer.settings.exchangeStatus = 0;
  db.exec(`CREATE TRIGGER fail_review BEFORE INSERT ON community_identity_reviews
    BEGIN SELECT RAISE(ABORT, 'isolated failure'); END`);
  const failed = await callback();
  assert.equal(failed.status, 500);
  assert.equal(failed.headers["referrer-policy"], "no-referrer");
  assert.equal(failed.headers["cache-control"], "private, no-store");
  assert.deepEqual(JSON.parse(failed.text), { error: "服务器错误" });
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM community_sessions").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM community_logins").get().n, 0);
});

test("password-only production requires a separate recovery host, local development still works", () => {
  const env = {
    NODE_ENV: "production",
    COMMUNITY_ADMIN_ORIGIN: "https://admin.example.test",
    COMMUNITY_SITE_ORIGIN: "https://reader.example.test",
    ADMIN_TRUSTED_PEERS: "127.0.0.1",
    ADMIN_INGRESS_SECRET: random(),
  };
  const req = {
    headers: { host: "admin.example.test", "x-community-ingress": env.ADMIN_INGRESS_SECRET },
    socket: { remoteAddress: "127.0.0.1" },
  };
  for (const recovery of [
    "",
    env.COMMUNITY_ADMIN_ORIGIN,
    env.COMMUNITY_ADMIN_ORIGIN + ":9443",
    env.COMMUNITY_SITE_ORIGIN,
  ]) {
    assert.throws(() => ingress({ ...env, COMMUNITY_RECOVERY_ORIGIN: recovery }, {}, true));
  }
  const boundary = ingress(
    { ...env, COMMUNITY_RECOVERY_ORIGIN: "https://rescue.example.test" },
    {},
    true,
  );
  assert.equal(boundary.privateRoute(req), null);
  req.headers.host = "rescue.example.test";
  assert.equal(boundary.privateRoute(req)?.kind, "recovery");
  req.headers.host = "localhost:3000";
  assert.equal(
    ingress(
      { NODE_ENV: "development", COMMUNITY_ADMIN_ORIGIN: "http://localhost:3000" },
      {},
      true,
    ).privateRoute(req)?.kind,
    "recovery",
  );
});

test("private gate checks the actual peer and the dedicated ingress proof in production", () => {
  const admin = "https://admin.example.test";
  const providers = { admin: { origin: admin } };
  const gateway = random();
  const env = {
    NODE_ENV: "production",
    COMMUNITY_ADMIN_ORIGIN: admin,
    ADMIN_TRUSTED_PEERS: "192.0.2.10",
  };
  assert.throws(() => ingress(env, providers, false));
  for (const invalid of ["", gateway + "=", "a".repeat(31), "a".repeat(129)])
    assert.throws(() => ingress({ ...env, ADMIN_INGRESS_SECRET: invalid }, providers, false));
  const boundary = ingress({ ...env, ADMIN_INGRESS_SECRET: gateway }, providers, false);
  const req = {
    method: "GET",
    headers: { host: "admin.example.test", "x-community-ingress": gateway },
    socket: { remoteAddress: "192.0.2.11" },
  };
  assert.equal(boundary.allowed(req, "/api/entries"), false);
  req.socket.remoteAddress = "::ffff:192.0.2.10";
  assert.equal(boundary.allowed(req, "/api/entries"), true);
});
