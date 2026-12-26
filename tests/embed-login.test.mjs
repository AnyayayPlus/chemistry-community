import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { approve, ownerOf } from "./support/community.mjs";
import { serveCommunity } from "./support/http.mjs";
import { testIssuer } from "./support/issuer.mjs";

const base = "/api/admin/oidc/";
const privateFrame = "https://id-embed.seeridia.link";
const attempt = () => randomBytes(16).toString("hex");
const cookie = (response, name) =>
  response.headers["set-cookie"]?.find((line) => line.startsWith(name + "="))?.split(";")[0];

function json(response, status, expected) {
  assert.equal(response.status, status);
  assert.match(response.headers["content-type"], /^application\/json\b/);
  assert.equal(response.headers["cache-control"], "private, no-store");
  const result = JSON.parse(response.text);
  if (expected) assert.deepEqual(result, expected);
  if (status !== 200) assert.equal(cookie(response, "cc_admin"), undefined);
  return result;
}

function empty(response) {
  assert.equal(response.status, 204);
  assert.equal(response.text, "");
}

function expired(response) {
  json(response, 404, { error: "attempt_expired" });
}

function silent(response, status = 404) {
  assert.equal(response.status, status);
  assert.match(response.headers["content-type"], /^text\/html\b/);
  assert.doesNotMatch(response.text, /BroadcastChannel|postMessage|seer\.auth\./);
  assert.equal(cookie(response, "cc_admin"), undefined);
}

function callbackScript(response, flow) {
  assert.equal(response.status, 200);
  assert.match(response.headers["content-type"], /^text\/html\b/);
  assert.equal(response.headers["cache-control"], "private, no-store");
  assert.equal(response.headers["referrer-policy"], "no-referrer");
  assert.equal(response.headers["set-cookie"], undefined);
  const script = response.text.match(/<script nonce="([^"]+)">([\s\S]*?)<\/script>/);
  assert.ok(script, "expected a nonce-protected callback script");
  const policy = response.headers["content-security-policy"];
  assert.equal(policy.match(/(?:^|;)\s*script-src\s+([^;]+)/)?.[1], "'nonce-" + script[1] + "'");
  if (flow.embedded) {
    assert.equal(response.headers["x-frame-options"], "SAMEORIGIN");
    assert.match(policy, /frame-ancestors 'self'/);
  }
  for (const key of ["code", "state", "iss", "error_description"]) {
    const value = flow.callback.searchParams.get(key);
    if (value) assert.ok(!response.text.includes(value));
  }
  return script[2];
}

function ready(response, flow) {
  const script = callbackScript(response, flow);
  // Both SDK modes only notify the initiating window. Results require /complete.
  const messages = [];
  if (flow.embedded) {
    const parent = {
      postMessage(data, origin) {
        messages.push([origin, structuredClone(data)]);
      },
    };
    runInNewContext(
      script,
      { history: { replaceState() {} }, location: flow.callback, window: { parent } },
      { timeout: 1000 },
    );
    assert.deepEqual(messages, [[flow.callback.origin, { type: "seer:ready", attempt: flow.id }]]);
    return;
  }
  class BroadcastChannel {
    constructor(name) {
      this.name = name;
    }
    postMessage(data) {
      messages.push([this.name, structuredClone(data)]);
    }
    close() {}
  }
  runInNewContext(
    script,
    {
      BroadcastChannel,
      history: { replaceState() {} },
      location: flow.callback,
      window: { close() {} },
    },
    { timeout: 1000 },
  );
  assert.deepEqual(messages, [["seer.auth." + flow.id, { type: "ready" }]]);
}

function adminSessions(db) {
  return db.prepare("SELECT count(*) AS n FROM community_sessions WHERE purpose='admin'").get().n;
}

function pendingId(db, purpose) {
  const row = db
    .prepare("SELECT id FROM community_identity_reviews WHERE purpose=? AND status='pending'")
    .get(purpose);
  assert.ok(row);
  return row.id;
}

async function setup(t, { enrollOnly = false, frameOrigin } = {}) {
  const issuer = await testIssuer();
  t.after(issuer.close);
  const env = { ...issuer.environment(), ...issuer.environment("admin") };
  if (frameOrigin !== undefined) env.SEER_FRAME_ORIGIN = frameOrigin;
  if (enrollOnly) {
    env.ADMIN_OIDC_ENROLL_ONLY = "true";
    env.ADMIN_OIDC_SUB = "";
  } else issuer.identity.sub = env.ADMIN_OIDC_SUB;
  const { db, send } = await serveCommunity(t, env);
  const admin = env.COMMUNITY_ADMIN_ORIGIN;
  const reader = env.COMMUNITY_SITE_ORIGIN;
  const post = (route, fields, cookie = "", headers = { origin: admin }) =>
    send(admin, base + route, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", cookie, ...headers },
      body: new URLSearchParams(fields).toString(),
    });
  const session = (cookie) => send(admin, base + "session", { headers: { cookie } });
  const entries = (cookie) => send(admin, "/api/entries", { headers: { cookie } });
  const complete = ({ id, cookie }) => post("complete", { attempt: id }, cookie);
  const cancel = ({ id, cookie }) => post("cancel", { attempt: id }, cookie);
  const finish = ({ callback, cookie, embedded }) =>
    send(callback.origin, callback.pathname + callback.search, {
      headers: { cookie, ...(embedded && { "sec-fetch-dest": "iframe" }) },
    });

  async function authorize(start, site, embedded = false) {
    assert.equal(start.status, 303);
    const location = new URL(start.headers.location);
    if (embedded) {
      assert.equal(location.origin, frameOrigin || privateFrame);
      assert.equal(location.pathname, "/api/v1/frame");
      assert.match(location.searchParams.get("state"), /^frame\.[\w-]{43}$/);
      assert.equal(location.searchParams.get("redirect_uri"), admin + base + "callback");
    } else assert.equal(location.origin, issuer.origin);
    // Emulate the frame's handoff to the local issuer. Never contact the private host.
    const target = embedded ? issuer.issuer + "/oauth2/authorize" + location.search : location;
    const authorization = await fetch(target, { redirect: "manual" });
    assert.equal(authorization.status, 303);
    const callback = new URL(authorization.headers.get("location"));
    assert.equal(callback.origin, site);
    assert.equal(callback.searchParams.get("state"), location.searchParams.get("state"));
    return callback;
  }

  async function begin({
    id = attempt(),
    previous = "",
    returnTo = "/",
    embedded = Boolean(id),
  } = {}) {
    const fields = embedded
      ? { mode: "embedded", attempt: id }
      : { returnTo, ...(id && { attempt: id }) };
    const start = await post("login", fields, previous);
    const callback = await authorize(start, admin, embedded);
    assert.equal(callback.pathname, base + "callback");
    assert.equal(callback.searchParams.get("iss"), issuer.issuer);
    if (id) assert.ok(!start.headers.location.includes(id));
    const proof = start.headers["set-cookie"].find((line) => /^seer\.[\w-]+\.login=/.test(line));
    assert.match(proof, /; HttpOnly\b/);
    return { id, callback, cookie: proof.split(";")[0], embedded };
  }

  async function readerLogin() {
    const start = await send(reader, "/api/account/login?returnTo=%2Flesson.html", {
      method: "POST",
      headers: { origin: reader },
    });
    const callback = await authorize(start, reader);
    const proof = cookie(start, "cc_flow_" + callback.searchParams.get("state"));
    assert.ok(proof);
    return finish({ callback, cookie: proof });
  }

  async function linkAdmin() {
    assert.equal((await readerLogin()).status, 403);
    assert.equal(approve(db, pendingId(db, "reader")), "new");
    assert.equal((await readerLogin()).status, 303);
    const owner = ownerOf(db, db.prepare("SELECT id FROM community_accounts").get().id);
    const flow = await begin();
    ready(await finish(flow), flow);
    const reference = pendingId(db, "admin");
    json(await complete(flow), 403, { status: "review", reference });
    assert.equal(approve(db, reference, "admin", owner), "linked");
    return owner;
  }

  return {
    admin,
    reader,
    db,
    send,
    post,
    begin,
    finish,
    complete,
    cancel,
    session,
    entries,
    linkAdmin,
    issuer: issuer.issuer,
    settings: issuer.settings,
    identity: issuer.identity,
  };
}

test("only the SDK login form can start an embedded attempt", async (t) => {
  const { reader, post } = await setup(t);
  const id = attempt();
  json(await post("frame", { attempt: id }), 404, { error: "not_found" });
  for (const fields of [
    { mode: "embedded" },
    { mode: "embedded", attempt: "bad" },
    { mode: "embedded", attempt: id, method: "github" },
    { mode: "embedded", attempt: id, frameOrigin: reader },
    { mode: "frame", attempt: id },
    [
      ["mode", "embedded"],
      ["attempt", id],
      ["attempt", id],
    ],
  ]) {
    json(await post("login", fields), 400, { error: "invalid_request" });
  }
  const fields = { mode: "embedded", attempt: id };
  assert.equal((await post("login", fields, "", { origin: reader })).status, 403);
});

test("the configured frame origin only changes the embedded authorization destination", async (t) => {
  const { begin, finish, complete } = await setup(t, { frameOrigin: "http://localhost:8123" });
  for (const embedded of [true, false]) {
    const flow = await begin({ embedded });
    ready(await finish(flow), flow);
    const result = json(await complete(flow), 403);
    assert.equal(result.status, "review");
  }
});

test("a cross-site iframe without the login cookie can only retry the callback", async (t) => {
  const { admin, begin, finish, send, complete, settings, db } = await setup(t, {
    enrollOnly: true,
  });
  const flow = await begin();
  const { callback } = flow;
  const visit = (headers) => send(admin, callback.pathname + callback.search, { headers });
  const headers = { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" };
  silent(await visit({ ...headers, "sec-fetch-site": "same-origin" }));
  silent(await visit({ ...headers, "sec-fetch-dest": "document" }));
  const response = await visit(headers);
  silent(response, 200);
  assert.ok(!response.text.includes(flow.id));
  const navigations = [];
  runInNewContext(
    callbackScript(response, flow),
    {
      history: { replaceState: (_, __, path) => navigations.push(path) },
      location: {
        href: callback.href,
        pathname: callback.pathname,
        replace: (href) => navigations.push(href),
      },
    },
    { timeout: 1000 },
  );
  assert.deepEqual(navigations, [callback.pathname, callback.href]);
  assert.equal(settings.exchanges, 0);
  json(await complete(flow), 202, { status: "pending" });
  ready(await finish(flow), flow);
  assert.equal(settings.exchanges, 1);
  expired(await complete({ ...flow, cookie: "" }));
  json(await complete(flow), 403, { status: "review", reference: pendingId(db, "admin") });
  expired(await complete(flow));
  assert.equal(adminSessions(db), 0);
});

test("admin SDK accepts only same-origin forms with one valid attempt", async (t) => {
  const { admin, reader, post, begin, complete, cancel } = await setup(t);
  const flow = await begin();
  const fields = { attempt: flow.id };
  for (const route of ["login", "complete", "cancel", "logout"]) {
    for (const headers of [{}, { origin: reader }]) {
      const response = await post(route, route === "logout" ? {} : fields, flow.cookie, headers);
      assert.equal(response.status, 403);
    }
  }
  for (const route of ["login", "complete", "cancel"]) {
    const headers = { origin: admin, "content-type": "application/json" };
    json(await post(route, fields, flow.cookie, headers), 415, { error: "invalid_content_type" });
    for (const value of ["", "a".repeat(31), "0".repeat(33), "A".repeat(32), "g".repeat(32)]) {
      json(await post(route, { attempt: value }, flow.cookie), 400, { error: "invalid_request" });
    }
    const duplicate = [
      ["attempt", flow.id],
      ["attempt", flow.id],
    ];
    json(await post(route, duplicate, flow.cookie), 400, { error: "invalid_request" });
    json(await post(route + "?attempt=" + flow.id, fields, flow.cookie), 400, {
      error: "invalid_request",
    });
  }
  for (const route of ["complete", "cancel"]) {
    json(await post(route, {}, flow.cookie), 400, { error: "invalid_request" });
  }
  json(await post("login", { ...fields, returnTo: "//other.test/" }, flow.cookie), 400, {
    error: "invalid_request",
  });
  json(await complete(flow), 202, { status: "pending" });
  empty(await cancel(flow));
});

test("a new attempt replaces the previous browser flow but not a different browser", async (t) => {
  const { db, begin, finish, complete, cancel, settings } = await setup(t);
  const first = await begin();
  const other = await begin();
  const next = await begin({ previous: first.cookie });
  assert.notEqual(first.cookie, next.cookie);
  silent(await finish(first));
  silent(await finish({ ...first, cookie: next.cookie }));
  expired(await complete(first));
  for (const cookie of ["", first.cookie, other.cookie]) {
    expired(await complete({ ...next, cookie }));
    empty(await cancel({ ...next, cookie }));
  }
  empty(await cancel({ ...next, id: attempt() }));
  json(await complete(next), 202, { status: "pending" });
  empty(await cancel(next));
  empty(await cancel(next));
  silent(await finish(next));
  json(await complete(next), 409, { error: "cancelled" });
  assert.equal(settings.exchanges, 0);
  json(await complete(other), 202, { status: "pending" });
  empty(await cancel(other));
  assert.equal(adminSessions(db), 0);
});

test("malformed callbacks and wrong browser proofs cannot consume a bound denial", async (t) => {
  const { begin, finish, complete, db, settings } = await setup(t);
  settings.cancel = true;
  const flow = await begin();
  flow.callback.searchParams.set("error_description", "private-diagnostic");
  for (const key of ["state", "iss", "error"]) {
    const callback = new URL(flow.callback);
    callback.searchParams.append(key, callback.searchParams.get(key));
    silent(await finish({ ...flow, callback }), 400);
  }
  const callback = new URL(flow.callback);
  callback.searchParams.delete("iss");
  silent(await finish({ ...flow, callback }), 400);
  callback.searchParams.set("iss", "https://other.test");
  silent(await finish({ ...flow, callback }), 400);
  const forged = new URL(flow.callback);
  forged.searchParams.set("state", attempt());
  silent(await finish({ ...flow, callback: forged }));
  const wrong =
    flow.cookie.split(".").slice(0, -1).join(".") + "." + randomBytes(32).toString("base64url");
  for (const cookie of ["", wrong, flow.cookie + "; " + flow.cookie]) {
    silent(await finish({ ...flow, cookie }));
  }
  ready(await finish(flow), flow);
  silent(await finish(flow));
  json(await complete(flow), 403, { error: "access_denied" });
  expired(await complete(flow));
  assert.equal(settings.exchanges, 0);
  assert.equal(adminSessions(db), 0);
});

test("a callback with both code and error fails validation before exchange", async (t) => {
  const { begin, finish, complete, cancel, settings } = await setup(t);
  const flow = await begin();
  assert.ok(flow.callback.searchParams.has("code"));
  flow.callback.searchParams.set("error", "access_denied");
  silent(await finish(flow), 400);
  json(await complete(flow), 202, { status: "pending" });
  assert.equal(settings.exchanges, 0);
  empty(await cancel(flow));
});

test("expired SDK rows cannot be used for callback or pickup", async (t) => {
  const { begin, finish, complete, db, linkAdmin, settings } = await setup(t);
  await linkAdmin();
  const expire = () => {
    const result = db
      .prepare("UPDATE community_sdk_logins SET expires=1 WHERE expires>?")
      .run(Date.now());
    assert.equal(result.changes, 1);
  };
  const first = await begin();
  const exchanges = settings.exchanges;
  expire();
  silent(await finish(first));
  expired(await complete(first));
  assert.equal(settings.exchanges, exchanges);
  const next = await begin();
  ready(await finish(next), next);
  expire();
  expired(await complete(next));
  assert.equal(adminSessions(db), 0);
});

test("enrollment only returns the pending reference and never opens management", async (t) => {
  const { begin, finish, complete, session, entries, db, settings } = await setup(t, {
    enrollOnly: true,
  });
  const flow = await begin();
  const response = await finish(flow);
  ready(response, flow);
  const reference = pendingId(db, "admin");
  assert.ok(!response.text.includes(reference));
  json(await complete(flow), 403, { status: "review", reference });
  expired(await complete(flow));
  json(await session(flow.cookie), 200, { status: "anonymous" });
  assert.equal((await entries(flow.cookie)).status, 401);
  assert.equal(settings.releases, 1);
  assert.equal(adminSessions(db), 0);
});

test("one callback and one pickup win concurrent requests and bridge the existing admin session", async (t) => {
  const { db, begin, finish, complete, session, entries, post, linkAdmin, settings } =
    await setup(t);
  const owner = await linkAdmin();
  const flow = await begin();
  const exchanges = settings.exchanges;
  const callbacks = await Promise.all([finish(flow), finish(flow)]);
  assert.deepEqual(
    callbacks.map((r) => r.status).sort((a, b) => a - b),
    [200, 404],
  );
  ready(
    callbacks.find((r) => r.status === 200),
    flow,
  );
  silent(callbacks.find((r) => r.status === 404));
  assert.equal(settings.exchanges, exchanges + 1);
  assert.equal(adminSessions(db), 0);
  json(await session(flow.cookie), 200, { status: "anonymous" });
  assert.equal((await entries(flow.cookie)).status, 401);
  expired(await complete({ ...flow, cookie: "" }));
  expired(await complete({ ...flow, id: attempt() }));
  const checks = settings.checks;
  const results = await Promise.all([complete(flow), complete(flow), complete(flow)]);
  assert.deepEqual(
    results.map((r) => r.status).sort((a, b) => a - b),
    [200, 404, 404],
  );
  results.filter((r) => r.status === 404).forEach(expired);
  assert.equal(settings.checks, checks + 1);
  const response = results.find((r) => r.status === 200);
  const result = json(response, 200, {
    status: "authenticated",
    user: { id: owner.publicId, displayName: "社区管理员" },
  });
  const auth = cookie(response, "cc_admin");
  assert.ok(auth);
  assert.match(
    response.headers["set-cookie"].find((line) => line.startsWith("cc_admin=")),
    /; HttpOnly\b/,
  );
  assert.ok(!response.headers["set-cookie"].some((line) => /^seer\.[\w-]+\.session=/.test(line)));
  assert.ok(!response.text.includes(auth.split("=")[1]));
  assert.equal(adminSessions(db), 1);
  silent(await finish(flow));
  expired(await complete(flow));
  json(await session(auth), 200, result);
  json(await entries(auth), 200, []);
  const releases = settings.releases;
  const logout = await post("logout", {}, auth);
  empty(logout);
  assert.equal(cookie(logout, "cc_admin"), "cc_admin=");
  assert.equal(settings.releases, releases + 1);
  assert.equal(adminSessions(db), 0);
  json(await session(auth), 200, { status: "anonymous" });
  assert.equal((await entries(auth)).status, 401);
});

test("only a claimed admin session can manage entries, and revocation stops writes", async (t) => {
  const { admin, send, begin, finish, complete, entries, session, settings, linkAdmin } =
    await setup(t);
  await linkAdmin();
  const flow = await begin();
  ready(await finish(flow), flow);
  const entry = { category: "members", name: "成员", links: [], position: 0 };
  const write = (cookie, method, path, data) =>
    send(admin, "/api/entries" + path, {
      method,
      headers: { cookie, origin: admin, "content-type": "application/json" },
      body: JSON.stringify(data),
    });
  assert.equal((await write(flow.cookie, "POST", "", entry)).status, 401);
  const auth = cookie(await complete(flow), "cc_admin");
  assert.ok(auth);
  const { id } = json(await write(auth, "POST", "", entry), 201);
  const path = "/" + id;
  assert.equal(json(await entries(auth), 200)[0].name, entry.name);
  json(await write(auth, "PUT", path, { ...entry, name: "更新" }), 200, { ok: true });
  assert.equal(json(await entries(auth), 200)[0].name, "更新");
  json(await write(auth, "DELETE", path), 200, { ok: true });
  json(await entries(auth), 200, []);
  settings.group = false;
  assert.equal((await write(auth, "POST", "", entry)).status, 401);
  settings.group = true;
  json(await session(auth), 200, { status: "anonymous" });
});

test("a cancel with a session cookie must match its original login attempt", async (t) => {
  const { begin, finish, complete, cancel, entries, linkAdmin, settings } = await setup(t);
  await linkAdmin();
  const flow = await begin();
  ready(await finish(flow), flow);
  const result = await complete(flow);
  json(result, 200);
  const auth = cookie(result, "cc_admin");
  assert.ok(auth);
  const releases = settings.releases;
  empty(await cancel({ ...flow, id: attempt() }));
  empty(await cancel({ id: attempt(), cookie: auth }));
  assert.equal((await entries(auth)).status, 200);
  empty(await cancel({ ...flow, cookie: auth }));
  assert.equal((await entries(auth)).status, 401);
  assert.equal(settings.releases, releases + 1);
});

test("a failed discovery returns the SDK login error without creating a flow", async (t) => {
  const { post, settings, db } = await setup(t);
  settings.metadata = { code_challenge_methods_supported: [] };
  const response = await post("login", { attempt: attempt() });
  json(response, 503, { error: "verification_unavailable" });
  assert.equal(response.headers["set-cookie"], undefined);
  assert.equal(db.prepare("SELECT count(*) AS n FROM community_sdk_logins").get().n, 0);
});

for (const [reason, options, status] of /** @type {[string, object, number][]} */ ([
  ["invalid nonce", { claims: { nonce: "wrong" } }, 403],
  ["missing group", { group: false }, 403],
  ["missing proof", { proof: false }, 403],
  ["access refused", { exchangeStatus: 403 }, 403],
  ["admission unavailable", { exchangeStatus: 503 }, 503],
  ["missing sid", { claims: { sid: "" } }, 403],
  ["non-scalar audience", { claims: { aud: ["admin-client"] } }, 403],
  ["email mismatch", { claims: { email: "different@example.test" } }, 403],
  ["unverified token email", { claims: { email_verified: false } }, 403],
  ["unverified userinfo", { info: { email_verified: false } }, 403],
  ["replayed grant", { exchangeStatus: 409 }, 403],
  ["cacheable admin grant", { maxAgeSeconds: 60 }, 503],
])) {
  test("embedded pickup reports " + reason + " once without a session", async (t) => {
    const { settings, begin, finish, complete, db } = await setup(t);
    Object.assign(settings, options);
    const flow = await begin();
    ready(await finish(flow), flow);
    json(await complete(flow), status, {
      error: status === 403 ? "access_denied" : "verification_unavailable",
    });
    silent(await finish(flow));
    expired(await complete(flow));
    assert.equal(adminSessions(db), 0);
    assert.equal(db.prepare("SELECT count(*) AS n FROM community_identity_reviews").get().n, 0);
  });
}

test("a different subject cannot enroll as the configured administrator", async (t) => {
  const { identity, begin, finish, complete, db } = await setup(t);
  identity.sub = "different-subject";
  const flow = await begin();
  ready(await finish(flow), flow);
  json(await complete(flow), 403, { error: "access_denied" });
  assert.equal(adminSessions(db), 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM community_identity_reviews").get().n, 0);
});

for (const status of [403, 503]) {
  test("pickup rechecks admission and releases the pending grant on " + status, async (t) => {
    const { settings, begin, finish, complete, linkAdmin, db } = await setup(t);
    await linkAdmin();
    const flow = await begin();
    ready(await finish(flow), flow);
    const { checks, releases } = settings;
    if (status === 403) settings.group = false;
    else settings.check = (send) => send({}, 503);
    json(await complete(flow), status, {
      error: status === 403 ? "access_denied" : "verification_unavailable",
    });
    assert.equal(settings.checks, checks + 1);
    assert.equal(settings.releases, releases + 1);
    settings.group = true;
    settings.check = null;
    expired(await complete(flow));
    assert.equal(adminSessions(db), 0);
  });
}

test("blocking the local admin link between callback and pickup prevents issuance", async (t) => {
  const { db, linkAdmin, begin, finish, complete, settings } = await setup(t);
  await linkAdmin();
  const flow = await begin();
  ready(await finish(flow), flow);
  const releases = settings.releases;
  db.exec("UPDATE community_identity_links SET status='blocked' WHERE purpose='admin'");
  json(await complete(flow), 403, { error: "access_denied" });
  assert.equal(settings.releases, releases + 1);
  assert.equal(adminSessions(db), 0);
});

test("unexpected bridge storage failure releases the grant without exposing diagnostics", async (t) => {
  const { db, linkAdmin, begin, finish, complete, settings } = await setup(t);
  await linkAdmin();
  const releases = settings.releases;
  db.exec(`CREATE TRIGGER local_fixture BEFORE INSERT ON community_sessions
    WHEN NEW.purpose='admin' BEGIN SELECT RAISE(ABORT,'local_fixture_failure'); END;`);
  const flow = await begin();
  ready(await finish(flow), flow);
  json(await complete(flow), 503, { error: "verification_unavailable" });
  assert.equal(settings.releases, releases + 1);
  assert.equal(adminSessions(db), 0);
  expired(await complete(flow));
});

test("cancel and logout release a ready grant exactly once before pickup", async (t) => {
  const { db, linkAdmin, begin, finish, complete, cancel, post, settings } = await setup(t);
  await linkAdmin();
  for (const action of ["cancel", "logout"]) {
    const flow = await begin();
    ready(await finish(flow), flow);
    const releases = settings.releases;
    empty(await cancel({ ...flow, id: attempt() }));
    assert.equal(settings.releases, releases);
    empty(action === "cancel" ? await cancel(flow) : await post("logout", {}, flow.cookie));
    empty(await cancel(flow));
    if (action === "cancel") json(await complete(flow), 409, { error: "cancelled" });
    else expired(await complete(flow));
    assert.equal(settings.releases, releases + 1);
  }
  assert.equal(adminSessions(db), 0);
});

for (const stage of ["exchange", "pickup"]) {
  test("cancel during " + stage + " wins against a late grant", { timeout: 10000 }, async (t) => {
    const { settings, begin, finish, complete, db, cancel, linkAdmin } = await setup(t);
    await linkAdmin();
    const flow = await begin();
    const started = Promise.withResolvers();
    const resume = Promise.withResolvers();
    const releases = settings.releases;
    const sessions = () => db.prepare("SELECT purpose, digest FROM community_sessions").all();
    const before = sessions();
    assert.deepEqual(
      before.map((row) => row.purpose),
      ["reader"],
    );
    const hold = () => {
      started.resolve();
      return resume.promise;
    };
    if (stage === "exchange") settings.beforeExchangeResponse = hold;
    else {
      ready(await finish(flow), flow);
      settings.check = async (send, grant) => {
        await hold();
        send(grant);
      };
    }
    const pending = stage === "exchange" ? finish(flow) : complete(flow);
    try {
      await started.promise;
      if (stage === "exchange") json(await complete(flow), 202, { status: "pending" });
      empty(await cancel(flow));
    } finally {
      resume.resolve();
    }
    if (stage === "exchange") silent(await pending);
    else expired(await pending);
    assert.equal(settings.releases, releases + 1);
    assert.deepEqual(sessions(), before);
    silent(await finish(flow));
    json(await complete(flow), 409, { error: "cancelled" });
  });
}

test("full-page login issues the host session directly and returns to a local path", async (t) => {
  const { begin, finish, linkAdmin, entries, settings } = await setup(t);
  await linkAdmin();
  const returnTo = "/?view=admin#entries";
  const response = await finish(await begin({ id: null, returnTo }));
  assert.equal(response.status, 303);
  assert.equal(response.headers.location, returnTo);
  const auth = cookie(response, "cc_admin");
  assert.ok(auth);
  assert.equal((await entries(auth)).status, 200);
  settings.cancel = true;
  const cancelled = await finish(await begin({ id: null, previous: auth }));
  silent(cancelled, 403);
  assert.equal((await entries(auth)).status, 401);
});

for (const action of ["cancel", "logout"]) {
  test(action + " before delivery of the new cookie revokes only that issuance", async (t) => {
    const { linkAdmin, begin, finish, complete, cancel, post, entries, settings } = await setup(t);
    await linkAdmin();
    const issue = async () => {
      const flow = await begin();
      ready(await finish(flow), flow);
      return { flow, auth: cookie(await complete(flow), "cc_admin") };
    };
    const other = await issue();
    const { flow, auth } = await issue();
    const before = settings.releases;
    empty(action === "cancel" ? await cancel(flow) : await post("logout", {}, flow.cookie));
    assert.equal((await entries(auth)).status, 401);
    assert.equal((await entries(other.auth)).status, 200);
    assert.equal(settings.releases, before + 1);
  });
}

test(
  "a newer SDK session failure blocks an older in-flight write",
  { timeout: 10000 },
  async (t) => {
    const { linkAdmin, begin, finish, complete, settings, session, send, admin, db } =
      await setup(t);
    await linkAdmin();
    const flow = await begin();
    ready(await finish(flow), flow);
    const auth = cookie(await complete(flow), "cc_admin");
    const started = Promise.withResolvers(),
      resume = Promise.withResolvers();
    settings.check = async (send, grant) => {
      started.resolve();
      await resume.promise;
      send(grant);
    };
    const writing = send(admin, "/api/entries", {
      method: "POST",
      headers: { origin: admin, cookie: auth },
      body: JSON.stringify({ name: "成员", category: "members", links: [], position: 0 }),
    });
    try {
      await started.promise;
      settings.check = (send) => send({}, 503);
      assert.equal((await session(auth)).status, 503);
    } finally {
      resume.resolve();
    }
    assert.equal((await writing).status, 503);
    assert.equal(db.prepare("SELECT count(*) AS n FROM entries").get().n, 0);
  },
);

test(
  "cancelling an enrollment while exchanging the grant leaves no review",
  { timeout: 10000 },
  async (t) => {
    const { begin, finish, settings, cancel, db } = await setup(t, { enrollOnly: true });
    const flow = await begin();
    const started = Promise.withResolvers(),
      resume = Promise.withResolvers();
    settings.beforeExchangeResponse = () => {
      started.resolve();
      return resume.promise;
    };
    const result = finish(flow);
    try {
      await started.promise;
      empty(await cancel(flow));
    } finally {
      resume.resolve();
    }
    silent(await result);
    assert.equal(
      db.prepare("SELECT count(*) AS n FROM community_identity_reviews WHERE purpose='admin'").get()
        .n,
      0,
    );
    assert.equal(settings.releases, 1);
  },
);

test("SDK rejects a changed same-origin discovery endpoint before starting login", async (t) => {
  const { post, settings, issuer } = await setup(t);
  settings.metadata = { token_endpoint: issuer + "/wrong" };
  json(await post("login", { attempt: attempt() }), 503, { error: "verification_unavailable" });
});
