import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { accounts } from "../server/accounts.mjs";
import { consumeNotices } from "../server/access-notices.mjs";
import { AccessUnavailable, serviceAccess } from "../server/authority-access.mjs";
import {
  approve,
  begin,
  finishLogin,
  login,
  pending,
  registerReader,
} from "./support/community.mjs";
import { testIssuer } from "./support/issuer.mjs";

async function setup(t) {
  const issuer = await testIssuer();
  const db = new DatabaseSync(":memory:");
  t.after(async () => {
    db.close();
    await issuer.close();
  });
  const env = { ...issuer.environment(), ...issuer.environment("admin") };
  const service = accounts(db, env);
  return { db, env, service, issuer, settings: issuer.settings };
}

test("V20 · trusted origins, strict discovery, audience, issuer, nonce, UserInfo and one-shot exchange", async (t) => {
  const { db, env, service, settings } = await setup(t);
  assert.throws(() =>
    accounts(db, { ...env, ADMIN_OIDC_ACCESS_SECRET: env.COMMUNITY_OIDC_ACCESS_SECRET }),
  );
  assert.throws(() => accounts(db, { ...env, COMMUNITY_OIDC_ACCESS_URL: "" }));
  assert.throws(() => accounts(db, { ...env, ADMIN_OIDC_CLIENT_ID: env.COMMUNITY_OIDC_CLIENT_ID }));
  assert.throws(() => accounts(db, { ...env, NODE_ENV: "production" }));
  settings.metadata = { jwks_uri: "https://wrong.example.test/jwks" };
  await assert.rejects(service.start("reader", "/a.html"));
  settings.metadata = {};
  for (const path of [
    "//bad.example.test/x",
    "/a/../api/admin",
    "/%61pi/login",
    "/admin/",
    "/u/p",
    "/api%2Fadmin",
    "/%252fexample",
    "/\\bad.example.test",
    "/\nsite",
  ]) {
    await assert.rejects(service.start("reader", path));
  }
  for (const claims of [
    { sid: null },
    { nonce: "wrong" },
    { aud: "admin-client" },
    { iss: "https://wrong.example.test" },
    { azp: "admin-client" },
    { email_verified: false },
  ]) {
    settings.claims = claims;
    await assert.rejects(login(service));
  }
  settings.claims = {};
  for (const info of [
    { sub: "different" },
    { email_verified: false },
    { email: "other@example.test" },
  ]) {
    settings.info = info;
    await assert.rejects(login(service));
  }
  settings.info = {};
  assert.equal(settings.exchanges, 0);
  const start = await begin(service);
  await assert.rejects(service.finish("admin", start.query, start.headers));
  settings.exchangeStatus = 503;
  await assert.rejects(service.finish("reader", start.query, start.headers), AccessUnavailable);
  await assert.rejects(service.finish("reader", start.query, start.headers));
  assert.equal(settings.exchanges, 1);
  assert.equal(db.prepare("SELECT count(*) AS n FROM community_identity_reviews").get().n, 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM community_sessions").get().n, 0);
});

test("old administrator restrictions cannot be silently ignored during an upgrade", async (t) => {
  const { db, env } = await setup(t);
  for (const obsolete of [
    { ADMIN_OIDC_ENROLL_ONLY: "true" },
    { ADMIN_OIDC_SUB: "previous-admin" },
    { ADMIN_OIDC_SUB_FILE: "/previous-admin" },
  ]) {
    assert.throws(() => accounts(db, { ...env, ...obsolete }), /obsolete administrator/);
  }
});

test("a revocation notice for one admin leaves a second admin's grant intact", async (t) => {
  const { db, service, settings, issuer } = await setup(t);
  const first = await login(service, "admin");
  const accessId = db.prepare("SELECT access_id FROM community_sessions").get().access_id;
  issuer.identity.sub = "another-admin";
  const second = await login(service, "admin");
  settings.notices = [{ id: randomUUID(), accessId, lease: randomUUID() }];
  assert.deepEqual(await consumeNotices(db, "admin", service.providers.admin.access), {
    acknowledged: 1,
    removed: 1,
  });
  assert.equal(await service.current(first.headers, "admin"), null);
  assert.ok(await service.current(second.headers, "admin"));
  db.exec("UPDATE community_sessions SET admin_subject='changed'");
  assert.equal(await service.current(second.headers, "admin"), null);
});

test("V20 · Authority alone admits admins, including subjects with an unrelated reader account", async (t) => {
  const { db, env, service: linked, settings } = await setup(t);
  const reader = await registerReader(db, linked);
  const user = await linked.current(reader.headers);
  settings.proof = false;
  await assert.rejects(login(linked, "admin"), /Admission denied/);
  settings.proof = true;
  assert.equal(await linked.current(reader.headers, "admin"), null);
  const admin = await login(linked, "admin");
  const first = await linked.current(admin.headers, "admin");
  assert.ok(first.id);
  assert.notEqual(first.id, user.id);
  assert.equal(db.prepare("SELECT count(*) n FROM community_accounts").get().n, 1);
  assert.equal(
    db.prepare("SELECT count(*) n FROM community_identity_reviews WHERE purpose='admin'").get().n,
    0,
  );
  assert.equal(await linked.current(admin.headers), null);
  const before = db
    .prepare("SELECT last_active,expires FROM community_sessions WHERE purpose='admin'")
    .get();
  // The SDK starts the lifetime at the callback, before the opener claims the result.
  assert.ok(before.expires - before.last_active <= 4 * 3600_000);
  assert.ok(before.expires - before.last_active > 4 * 3600_000 - 10_000);
  const checks = settings.checks;
  await linked.current(admin.headers, "admin");
  await linked.current(admin.headers, "admin");
  assert.equal(settings.checks, checks + 2);
  assert.equal(
    db.prepare("SELECT last_active FROM community_sessions WHERE purpose='admin'").get()
      .last_active,
    before.last_active,
  );
  db.prepare("UPDATE community_sessions SET last_active=? WHERE purpose='admin'").run(
    Date.now() - 30 * 60_000,
  );
  assert.equal(await linked.current(admin.headers, "admin"), null);
  const another = await login(linked, "admin");
  settings.group = false;
  assert.equal(await linked.current(another.headers, "admin"), null);
  settings.group = true;
  assert.equal(await linked.current(another.headers, "admin"), null);
  assert.ok(await linked.current(reader.headers));
  const confirmed = await login(linked, "admin");
  const switching = await begin(linked, "admin");
  const rotated = accounts(db, { ...env, ADMIN_OIDC_VERSION: "next" });
  assert.equal(await rotated.current(confirmed.headers, "admin"), null);
  await assert.rejects(finishLogin(linked, "admin", switching));
  assert.ok(await rotated.current(reader.headers));
  db.exec("UPDATE community_sessions SET account_id='someone-else' WHERE purpose='reader'");
  assert.equal(await rotated.current(reader.headers), null);
});

test("logout cancels only this browser's pending and claimed flows before session commit", async (t) => {
  const { db, service: linked, settings } = await setup(t);
  const reader = await registerReader(db, linked);
  for (const purpose of ["reader", "admin"]) {
    const other = purpose === "admin" ? "reader" : "admin";
    const active = purpose === "reader" ? reader : await login(linked, purpose);
    const callback = await begin(linked, purpose);
    const pendingTab = purpose === "reader" ? await begin(linked, purpose) : null;
    const anotherDevice = await begin(linked, purpose);
    const otherPurpose = await begin(linked, other);
    const headers = {
      cookie: [active, callback, pendingTab, otherPurpose]
        .filter(Boolean)
        .map((r) => r.headers.cookie)
        .join("; "),
    };
    const access = linked.providers[purpose].access;
    const exchange = access.exchange;
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    access.exchange = async (proof) => {
      const admission = await exchange(proof);
      started.resolve();
      await resume.promise;
      return admission;
    };
    const before = settings.exchanges;
    const releases = settings.releases;
    const inFlight = finishLogin(linked, purpose, {
      ...callback,
      headers: purpose === "admin" ? callback.headers : headers,
    });
    await started.promise;
    await assert.rejects(
      finishLogin(linked, purpose, {
        ...callback,
        headers: purpose === "admin" ? callback.headers : headers,
      }),
    );
    await linked.logout(headers, purpose);
    resume.resolve();
    await assert.rejects(inFlight, /Expired login/);
    access.exchange = exchange;
    if (pendingTab) await assert.rejects(linked.finish(purpose, pendingTab.query, headers));
    assert.equal(settings.exchanges, before + 1);
    assert.equal(settings.releases, releases + 2);
    assert.equal(await linked.current(active.headers, purpose), null);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM community_sessions WHERE purpose=?").get(purpose).n,
      0,
    );
    for (const [kind, flow] of [
      [purpose, anotherDevice],
      [other, otherPurpose],
    ]) {
      const result = await finishLogin(linked, kind, flow);
      await linked.logout({ cookie: result.cookies.at(-1).split(";")[0] }, kind);
    }
  }
});

test("a claim expired during exchange cannot create a new reader or be replayed", async (t) => {
  const { db, service, settings } = await setup(t);
  const review = await pending(service);
  assert.equal(approve(db, review), "new");
  const flow = await begin(service);
  const access = service.providers.reader.access;
  const exchange = access.exchange;
  access.exchange = async (proof) => {
    const admission = await exchange(proof);
    db.exec("UPDATE community_logins SET expires=0 WHERE claimed=1");
    return admission;
  };
  const before = settings.exchanges;
  const released = settings.releases;
  await assert.rejects(service.finish("reader", flow.query, flow.headers), /Expired login/);
  await assert.rejects(service.finish("reader", flow.query, flow.headers), /Expired login/);
  assert.equal(settings.exchanges, before + 1);
  assert.equal(settings.releases, released + 1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM community_accounts").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM community_logins").get().n, 0);
});

test("online checks fail closed, newer denial wins and local logout survives release failure", async (t) => {
  const { db, service, settings } = await setup(t);
  const { headers } = await registerReader(db, service);
  for (const bad of [
    (send) => send({}, 429),
    (send) => send({}, 503),
    (send) => send({}, 401),
    (send, ok) => send({ ...ok, accessId: "acc_different" }),
    (send, ok) => send({ ...ok, expiresAt: new Date(Date.now()).toISOString() }),
    (send, ok) => send({ ...ok, maxAgeSeconds: 61 }),
    (send, ok) => send({ ...ok, extra: true }),
  ]) {
    settings.check = bad;
    await assert.rejects(service.current(headers), AccessUnavailable);
  }
  settings.check = null;
  assert.ok(await service.current(headers));
  for (const status of [503, 403]) {
    const waiting = Promise.withResolvers();
    settings.check = (send, ok) => waiting.resolve(() => send(ok));
    const delayed = service.current(headers);
    const complete = await waiting.promise;
    settings.check = (send) => send({}, status);
    if (status === 503) await assert.rejects(service.current(headers), AccessUnavailable);
    else assert.equal(await service.current(headers), null);
    complete();
    if (status === 503) await assert.rejects(delayed, AccessUnavailable);
    else assert.equal(await delayed, null);
  }
  settings.check = null;
  assert.equal(await service.current(headers), null);
  const next = await login(service);
  const warnings = [];
  t.mock.method(console, "warn", (event) => warnings.push(JSON.parse(event)));
  const access = service.providers.reader.access;
  const baseline = access.releaseStats();
  const calls = settings.releases;
  settings.releaseFail = true;
  const logout = service.logout(next.headers, "reader");
  assert.equal(await service.current(next.headers), null);
  assert.equal((await logout).unconfirmed, true);
  assert.equal(settings.releases, calls + 2);
  assert.deepEqual(warnings, [
    {
      event: "community_release_unconfirmed",
      purpose: "reader",
      confirmed: baseline.confirmed,
      retried: 1,
      unconfirmed: 1,
    },
  ]);
  assert.equal(access.releaseStats().unconfirmed, 1);
  settings.releaseFail = false;
  settings.releaseStatuses = [503];
  assert.equal(await access.release("acc_" + randomUUID()), true);
  assert.equal(settings.releases, calls + 4);
  settings.releaseStatuses = [401, 403, 429, 302];
  for (let i = 0; i < 4; i++) assert.equal(await access.release("acc_" + randomUUID()), false);
  assert.equal(settings.releases, calls + 8);
  assert.equal(warnings.length, 5);
  assert.deepEqual(access.releaseStats(), {
    confirmed: baseline.confirmed + 1,
    retried: 2,
    unconfirmed: 5,
  });
  assert.equal(db.prepare("SELECT count(*) AS n FROM community_sessions").get().n, 0);
  db.exec(
    "CREATE TRIGGER fail_login BEFORE INSERT ON community_sessions BEGIN SELECT RAISE(ABORT,'stop'); END",
  );
  const previous = settings.releases;
  await assert.rejects(login(service));
  assert.equal(settings.releases, previous + 1);
});

test("notices · durable removal before ack, failed ack redelivery, duplicate, wrong service and late old notice", async (t) => {
  const { db, env, service, settings } = await setup(t);
  const { headers } = await registerReader(db, service);
  const old = db.prepare("SELECT access_id FROM community_sessions").get().access_id;
  const access = serviceAccess(env, "reader");
  const notice = { id: randomUUID(), lease: randomUUID(), accessId: old };
  settings.notices = [notice];
  assert.equal((await consumeNotices(db, "admin", serviceAccess(env, "admin"))).removed, 0);
  assert.ok(await service.current(headers));
  settings.ackFail = true;
  await assert.rejects(consumeNotices(db, "reader", access));
  assert.equal(await service.current(headers), null);
  const newer = await login(service);
  settings.ackFail = false;
  settings.notices = [{ ...notice, lease: randomUUID() }];
  assert.deepEqual(await consumeNotices(db, "reader", access), { acknowledged: 1, removed: 0 });
  assert.ok(await service.current(newer.headers));
  const acks = settings.acknowledged;
  settings.notices = [{ ...notice, accessId: "invalid" }];
  await assert.rejects(consumeNotices(db, "reader", access));
  assert.equal(settings.acknowledged, acks);
  const latest = db.prepare("SELECT access_id FROM community_sessions").get().access_id;
  settings.notices = [{ ...notice, accessId: latest }];
  db.exec(
    "CREATE TRIGGER fail_notice BEFORE DELETE ON community_sessions BEGIN SELECT RAISE(ABORT,'stop'); END",
  );
  await assert.rejects(consumeNotices(db, "reader", access));
  assert.equal(settings.acknowledged, acks);
  assert.ok(await service.current(newer.headers));
  db.exec("DROP TRIGGER fail_notice");
  assert.deepEqual(await consumeNotices(db, "reader", access), { acknowledged: 1, removed: 1 });
  assert.equal(await service.current(newer.headers), null);
});

test("notices · a full batch commits locally before serial acknowledgements", async (t) => {
  const { db } = await setup(t);
  const items = Array.from({ length: 25 }, () => ({
    id: randomUUID(),
    accessId: "acc_" + randomUUID(),
    lease: randomUUID(),
  }));
  let count = 0,
    pendingAck = false;
  const access = {
    claim: async () => ({ items }),
    async ack(id, lease) {
      assert.equal(db.isTransaction, false);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM community_revocations").get().n, 25);
      assert.equal(pendingAck, false);
      pendingAck = true;
      await Promise.resolve();
      assert.ok(items[count].id === id && items[count].lease === lease);
      count++;
      pendingAck = false;
    },
  };
  assert.deepEqual(await consumeNotices(db, "reader", access), { acknowledged: 25, removed: 0 });
  assert.equal(count, 25);
});

test("notices · revocation before local commit prevents creating the revoked session", async (t) => {
  const { db, service, settings } = await setup(t);
  const access = service.providers.reader.access;
  const exchange = access.exchange;
  const reviewId = await pending(service);
  assert.equal(approve(db, reviewId), "new");
  access.exchange = async (idToken) => {
    const admission = await exchange(idToken);
    settings.notices = [{ id: randomUUID(), accessId: admission.accessId, lease: randomUUID() }];
    assert.equal((await consumeNotices(db, "reader", access)).removed, 0);
    return admission;
  };
  await assert.rejects(login(service), /Revoked admission/);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM community_sessions").get().n, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM community_accounts").get().n, 0);
  access.exchange = exchange;
  assert.ok(await service.current((await login(service)).headers));
});

test("V18 · changed or stale registration proof cannot create a replacement account", async (t) => {
  const { db, service, issuer } = await setup(t);
  const first = await pending(service);
  assert.equal(approve(db, first), "new");
  issuer.identity.email = "changed@example.test";
  const second = await pending(service);
  assert.notEqual(first, second);
  assert.equal(approve(db, second), "new");
  db.exec("UPDATE community_identity_reviews SET decided_at=0");
  assert.notEqual(await pending(service), second);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM community_accounts").get().n, 0);
});

test("V20 · restoring a local account or identity link cannot revive its previous session", async (t) => {
  const { db, service } = await setup(t);
  const first = await registerReader(db, service);
  db.exec("UPDATE community_accounts SET disabled=1; UPDATE community_accounts SET disabled=0");
  assert.equal(await service.current(first.headers), null);
  const second = await login(service);
  db.exec(
    "UPDATE community_identity_links SET status='blocked'; UPDATE community_identity_links SET status='active'",
  );
  assert.equal(await service.current(second.headers), null);
});
