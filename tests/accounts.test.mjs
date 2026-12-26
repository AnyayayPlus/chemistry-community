import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { accounts } from "../server/accounts.mjs";
import { editorContributions } from "../server/editor-contributions.mjs";
import { approve, ownerOf, pending, startLogin, finishLogin } from "./support/community.mjs";
import { testIssuer } from "./support/issuer.mjs";

test("OIDC callback binds a verified subject to its draft, role and merged credits", async (t) => {
  const provider = await testIssuer();
  const db = new DatabaseSync(":memory:");
  t.after(async () => {
    db.close();
    await provider.close();
  });
  const site = provider.environment().COMMUNITY_SITE_ORIGIN;
  const service = accounts(db, { ...provider.environment(), ...provider.environment("admin") });
  async function roundTrip(purpose, returnTo = "/lesson.html?view=1#part") {
    const start = await startLogin(service, purpose, returnTo);
    const authorize = await fetch(start.location, { redirect: "manual" });
    assert.equal(authorize.status, 303);
    const callback = new URL(authorize.headers.get("location"));
    const headers = { cookie: start.cookies[0].split(";")[0] };
    const finish = (headers) =>
      finishLogin(service, purpose, {
        query: callback.searchParams,
        headers,
        attempt: start.attempt,
      });
    await assert.rejects(finish({}));
    const result = await finish(headers);
    await assert.rejects(finish(headers));
    return { result, headers: { cookie: result.cookies.at(-1).split(";")[0] } };
  }
  await assert.rejects(service.start("reader", "//other.example.test"));
  assert.equal(approve(db, await pending(service)), "new");
  const first = await roundTrip("reader");
  assert.equal(first.result.location, site + "/lesson.html?view=1#part");
  const user = await service.current(first.headers);
  assert.equal(user.display_name, null);
  assert.equal(await service.current(first.headers, "admin"), null);
  assert.notEqual(user.public_id, user.id);
  db.prepare("UPDATE community_accounts SET display_name=? WHERE id=?").run("读者", user.id);
  const repository = "Test/Notes",
    branch = "master",
    repo = { full_name: repository };
  let entry;
  const credits = editorContributions(db, {
    repository,
    branch,
    accountsOnly: true,
    request: async (url) => {
      const pr = {
        number: 3,
        state: "closed",
        head: { ref: entry.head, repo },
        base: { ref: branch, repo },
        merged_at: "2026-01-01T00:00:00Z",
      };
      if (url.endsWith("/files?per_page=100&page=1"))
        return Response.json([{ filename: entry.path, status: "modified", changes: 1 }]);
      return Response.json([pr]);
    },
  });
  entry = {
    repository,
    branch,
    head: "editor/" + "a".repeat(40),
    path: "文章.md",
    contributor: { accountId: user.id, name: "读者", email: user.email },
  };
  assert.equal(credits.record(entry), 201);
  assert.deepEqual(credits.list(), []);
  assert.equal(credits.submissions(user.id)[0].state, "pending");
  await credits.sync();
  assert.equal(credits.submissions(user.id, true).length, 1);
  provider.settings.includeEmailInIdToken = false;
  provider.identity.email = "changed@example.test";
  const again = await roundTrip("reader");
  assert.equal((await service.current(again.headers)).id, user.id);
  assert.equal((await service.current(again.headers)).email, provider.identity.email);
  db.prepare("UPDATE community_accounts SET display_name=? WHERE id=?").run("新署名", user.id);
  assert.equal(
    credits.record({
      ...entry,
      contributor: { accountId: user.id, name: "新署名", email: provider.identity.email },
    }),
    200,
  );
  assert.equal(credits.list(entry.path)[0].name, "新署名");
  assert.equal(db.prepare("SELECT email FROM editor_contributions").get().email, "");
  provider.identity.sub = "another-subject";
  assert.equal(approve(db, await pending(service)), "conflict");
  assert.equal(db.prepare("SELECT count(*) AS n FROM community_accounts").get().n, 1);
  await assert.rejects(roundTrip("admin"));
  provider.identity.sub = "directory-admin";
  assert.equal(
    approve(db, await pending(service, "admin"), "admin", ownerOf(db, user.id)),
    "linked",
  );
  const admin = await roundTrip("admin");
  assert.ok(await service.current(admin.headers, "admin"));
  assert.equal(await service.current(admin.headers), null);
  await service.logout(admin.headers, "admin");
  assert.equal(await service.current(admin.headers, "admin"), null);
  provider.identity.email_verified = false;
  await assert.rejects(roundTrip("reader"));
});

test("cancelled login returns to the draft once, and expired flows cannot create a session", async (t) => {
  const provider = await testIssuer();
  const db = new DatabaseSync(":memory:");
  t.after(async () => {
    db.close();
    await provider.close();
  });
  const site = provider.environment().COMMUNITY_SITE_ORIGIN;
  const service = accounts(db, { ...provider.environment(), ...provider.environment("admin") });
  const article = "/lesson.html?view=1#paragraph";
  const start = await service.start("reader", article);
  const state = new URL(start.location).searchParams.get("state");
  const cancellation = new URLSearchParams({ state, error: "access_denied" });
  const headers = { cookie: start.cookies[0].split(";")[0] };
  await assert.rejects(service.finish("reader", cancellation, {}));
  const result = await service.finish("reader", cancellation, headers);
  assert.equal(result.location, site + article);
  assert.equal(result.cookies.length, 1);
  assert.match(result.cookies[0], /Max-Age=0/);
  await assert.rejects(service.finish("reader", cancellation, headers));

  const retry = await service.start("reader", article);
  const authorization = await fetch(retry.location, { redirect: "manual" });
  const callback = new URL(authorization.headers.get("location")).searchParams;
  db.prepare("UPDATE community_logins SET expires=0 WHERE state=?").run(callback.get("state"));
  await assert.rejects(
    service.finish("reader", callback, { cookie: retry.cookies[0].split(";")[0] }),
    /Expired login/,
  );
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM community_sessions").get().count, 0);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM community_accounts").get().count, 0);
});
