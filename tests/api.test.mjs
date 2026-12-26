import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { serveCommunity } from "./support/http.mjs";

test("authentication, CRUD and public privacy", async (t) => {
  const secret = randomBytes(32).toString("hex");
  const internal = randomBytes(32).toString("hex");
  const { origin: base } = await serveCommunity(t, {
    ADMIN_PASSWORD: secret,
    EDITOR_CONTRIBUTIONS_TOKEN: internal,
  });
  let r = await fetch(base + "/api/entries");
  assert.equal(r.status, 401);
  assert.equal(r.headers.get("cache-control"), "private, no-store");
  const credit = {
    repository: "AnyayayPlus/Chemistry-Note",
    branch: "master",
    head: "editor/" + "f".repeat(40),
    path: "01 试点/课文.md",
    contributor: { name: "读者甲", email: "private@example.test" },
    merged_at: "2026-01-01",
  };
  const register = (authorization) =>
    fetch(base + "/api/internal/editor-contributions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization },
      body: JSON.stringify(credit),
    });
  assert.equal((await register("")).status, 403);
  assert.equal((await register("Bearer " + internal)).status, 201);
  const published = await fetch(base + "/api/public/editor-contributors");
  assert.equal(published.status, 200);
  assert.deepEqual(await published.json(), { contributors: [] });
  r = await fetch(base + "/api/login", {
    method: "POST",
    headers: { "content-type": "application/json", origin: base },
    body: JSON.stringify({ password: secret }),
  });
  assert.equal(r.status, 200);
  const cookie = r.headers.get("set-cookie").split(";")[0];
  const entry = {
    category: "appreciators",
    position: 0,
    name: "测试",
    email: "private@example.com",
    amount_cents: 520,
    currency: "CNY",
    date: "2026-01-01",
    message: "谢谢",
    links: [],
    visible: true,
  };
  r = await fetch(base + "/api/entries", {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin: base },
    body: JSON.stringify(entry),
  });
  assert.equal(r.status, 201);
  const { id } = await r.json();
  r = await fetch(base + "/api/public");
  assert.equal(
    r.headers.get("cache-control"),
    "public, max-age=60, s-maxage=86400, must-revalidate",
  );
  const etag = r.headers.get("etag");
  assert.ok(etag);
  const result = await r.json();
  assert.equal(result.appreciators[0].amount, "5.20 CNY");
  assert.ok(!JSON.stringify(result).includes("private@example.com"));
  r = await fetch(base + "/api/public", { headers: { "if-none-match": `W/${etag}` } });
  assert.equal(r.status, 304);
  assert.equal(r.headers.get("access-control-allow-origin"), "*");
  r = await fetch(base + "/api/public", { method: "HEAD" });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get("etag"), etag);
  r = await fetch(base + `/api/entries/${id}`, {
    method: "PUT",
    headers: { "content-type": "application/json", cookie, origin: base },
    body: JSON.stringify({ ...entry, visible: false }),
  });
  assert.equal(r.status, 200);
  r = await fetch(base + "/api/public", { headers: { "if-none-match": etag } });
  assert.equal(r.status, 200);
  assert.notEqual(r.headers.get("etag"), etag);
  assert.equal((await r.json()).appreciators.length, 0);
  r = await fetch(base + `/api/entries/${id}`, {
    method: "DELETE",
    headers: { cookie, origin: base },
  });
  assert.equal(r.status, 200);
});
