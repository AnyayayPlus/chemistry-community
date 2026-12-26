import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, constants } from "node:sqlite";
import test from "node:test";
import { accounts } from "../server/accounts.mjs";
import { accountTables, reviewIdentity } from "../server/account-store.mjs";
import {
  backupDatabase,
  migrationSummary,
  rebuildAccounts,
  verifyDatabase,
  verifyOwnership,
} from "../server/account-migration.mjs";
import { editorContributions } from "../server/editor-contributions.mjs";
import {
  approve,
  begin,
  login,
  pending,
  registerReader,
  reviewRefs,
} from "./support/community.mjs";
import { testIssuer } from "./support/issuer.mjs";

function originalDatabase(t, issuer) {
  const root = mkdtempSync(join(tmpdir(), "cc-migrate-"));
  const db = new DatabaseSync(join(root, "source.sqlite"));
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
    CREATE TABLE community_accounts (
      id TEXT PRIMARY KEY, public_id TEXT NOT NULL UNIQUE, issuer TEXT NOT NULL, subject TEXT NOT NULL,
      email TEXT NOT NULL, display_name TEXT, disabled INTEGER NOT NULL DEFAULT 0, UNIQUE(issuer, subject)
    );
    CREATE TABLE community_sessions (
      digest TEXT PRIMARY KEY, account_id TEXT NOT NULL, purpose TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE community_logins (
      state TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, purpose TEXT NOT NULL,
      verifier TEXT NOT NULL, nonce TEXT NOT NULL, return_to TEXT NOT NULL, expires INTEGER NOT NULL
    );
    CREATE TABLE dependant(owner TEXT REFERENCES community_accounts(id) ON DELETE CASCADE);
    CREATE TABLE audit(n INTEGER);
    CREATE INDEX by_name ON community_accounts(display_name) WHERE disabled=0;
    CREATE TRIGGER named AFTER UPDATE OF display_name ON community_accounts
      BEGIN INSERT INTO audit VALUES(1); END;
    CREATE VIEW published_names AS SELECT public_id,display_name FROM community_accounts;
    CREATE TABLE editor_contributions (
      id INTEGER PRIMARY KEY, repository TEXT NOT NULL, branch TEXT NOT NULL, head TEXT NOT NULL,
      source_path TEXT NOT NULL, name TEXT NOT NULL, email TEXT NOT NULL, account_id TEXT,
      pr INTEGER, merged_path TEXT, merged_at TEXT, settled INTEGER NOT NULL DEFAULT 0,
      next_check INTEGER NOT NULL DEFAULT 0, UNIQUE(repository,branch,head)
    );`);
  const add = db.prepare("INSERT INTO community_accounts VALUES(?,?,?,?,?,?,?)");
  add.run("a", "public-a", issuer, "local-reader", "reader@example.test", "旧署名", 0);
  add.run("b", "public-b", issuer, "directory-admin", "admin@example.test", "另一人", 0);
  add.run("c", "public-c", issuer, "inactive", "disabled@example.test", "已停用", 1);
  db.exec(`INSERT INTO dependant VALUES('a');
    INSERT INTO editor_contributions VALUES
      (7,'test/repo','main','old1','a.md','旧署名','','a',20,'a.md','2026-01-01',1,0),
      (9,'test/repo','main','old2','b.md','旧署名','','a',22,NULL,NULL,0,0),
      (11,'test/repo','main','old3','c.md','另一人','','b',23,NULL,NULL,0,0);
    INSERT INTO community_sessions VALUES('obsolete','a','reader',9999999999999);
    INSERT INTO community_logins VALUES('old','old','reader','old','old','/',9999999999999);`);
  const owner = (id) => {
    const row = db.prepare("SELECT * FROM community_accounts WHERE id=?").get(id);
    return {
      accountId: id,
      publicId: row.public_id,
      original: { issuer: row.issuer, subject: row.subject },
    };
  };
  return { db, root, owner };
}

test("V18 · new-reader approval stays pending until both legacy NOT NULL constraints are removed", async (t) => {
  const { db } = originalDatabase(t, "https://old.example.test");
  const issuer = await testIssuer();
  t.after(issuer.close);
  issuer.identity.email = "new-reader@example.test";
  accountTables(db);
  const application = accounts(db, issuer.environment());
  const reference = await pending(application);
  assert.throws(() => approve(db, reference), /rebuild/i);
  assert.equal(db.prepare("SELECT status FROM community_identity_reviews").get().status, "pending");
  assert.equal(db.prepare("SELECT count(*) AS n FROM community_identity_decisions").get().n, 0);
  assert.equal(rebuildAccounts(db), true);
  assert.equal(approve(db, reference), "new");
  const created = await login(application);
  assert.ok(await application.current(created.headers));
  assert.equal(
    db
      .prepare(
        "SELECT count(*) AS n FROM community_accounts WHERE issuer IS NULL AND subject IS NULL",
      )
      .get().n,
    1,
  );
});

test("upgrade replaces the old binding trigger and retires only old admin traffic", async (t) => {
  const center = await testIssuer();
  t.after(center.close);
  const db = new DatabaseSync(":memory:");
  t.after(() => db.close());
  const env = { ...center.environment(), ...center.environment("admin") };
  const previous = accounts(db, env);
  const reader = await registerReader(db, previous);
  const { id } = await previous.current(reader.headers);
  db.exec(`
    DROP TRIGGER community_session_binding_v2;
    ALTER TABLE community_sessions DROP COLUMN admin_subject;
    CREATE TRIGGER community_session_binding BEFORE INSERT ON community_sessions
      WHEN NEW.identity_link_id IS NULL
      BEGIN SELECT RAISE(ABORT,'Missing old binding'); END;
    UPDATE community_providers SET version='old-admin' WHERE purpose='admin';
    INSERT INTO community_sdk_logins(key,value,expires,provider_version)
      VALUES('pending','{}',9999999999999,'old-admin');
    INSERT INTO community_sessions(digest, account_id, purpose, expires, provider_version, identity_link_id)
      SELECT 'old', account_id, 'admin', expires, 'old-admin', identity_link_id FROM community_sessions;
  `);
  const current = accounts(db, env);
  accountTables(db);
  assert.equal(db.prepare("SELECT count(*) n FROM community_sdk_logins").get().n, 0);
  assert.equal(
    db.prepare("SELECT count(*) n FROM community_sessions WHERE purpose='admin'").get().n,
    0,
  );
  assert.equal((await current.current(reader.headers)).id, id);
  const admin = await login(current, "admin");
  assert.notEqual((await current.current(admin.headers, "admin")).id, id);
  assert.throws(
    () =>
      db.exec(`INSERT INTO community_sessions(digest,account_id,purpose,expires,admin_subject,access_id,provider_version,last_active)
    VALUES('bad','unlinked','reader',9999999999999,'subject','grant','reader',1)`),
    /Invalid community session binding/,
  );
  verifyDatabase(db);
});

test("Compose forwards old admin restrictions for startup validation", (t) => {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ADMIN_OIDC_ENROLL_ONLY: "true",
    ADMIN_OIDC_SUB: "previous",
    ADMIN_OIDC_SUB_FILE: "/old",
    ADMIN_TRUSTED_PEERS: "127.0.0.1",
    ADMIN_INGRESS_SECRET_FILE: "/test",
  };
  if (spawnSync("docker", ["compose", "version"], { env }).status !== 0)
    return t.skip("Docker Compose unavailable");
  for (const overlay of [[], ["-f", "docs/authority-compose.yaml"]]) {
    const result = spawnSync(
      "docker",
      [
        "compose",
        "--env-file",
        "/dev/null",
        "-f",
        "compose.yaml",
        ...overlay,
        "config",
        "--format",
        "json",
      ],
      { env, encoding: "utf8" },
    );
    assert.equal(result.status, 0);
    const values = JSON.parse(result.stdout).services.community.environment;
    for (const key of ["ADMIN_OIDC_ENROLL_ONLY", "ADMIN_OIDC_SUB", "ADMIN_OIDC_SUB_FILE"])
      assert.equal(values[key], env[key]);
  }
});

test("V18 · WAL backup, repeated expansion, interrupted rebuild, FK, triggers and ownership", async (t) => {
  const { db, root, owner } = originalDatabase(t, "https://old.example.test");
  const target = join(root, "snapshot.sqlite");
  await backupDatabase(db, target);
  await assert.rejects(backupDatabase(db, target));
  const restored = new DatabaseSync(target, { readOnly: true });
  assert.equal(restored.prepare("SELECT count(*) AS n FROM editor_contributions").get().n, 3);
  t.after(() => restored.close());
  accountTables(db);
  accountTables(db);
  const decision = { ...reviewRefs, ...owner("a"), purpose: "reader", action: "legacy" };
  assert.equal(reviewIdentity(db, decision), "linked");
  assert.equal(reviewIdentity(db, decision), "linked");
  assert.equal(reviewIdentity(db, { ...decision, publicId: "public-b" }), "conflict");
  assert.equal(reviewIdentity(db, { ...decision, accountId: "missing" }), "missing");
  assert.equal(migrationSummary(db).legacyUnassigned, 2);
  assert.equal(db.prepare("SELECT count(*) AS n FROM community_identity_links").get().n, 1);
  const before = db.prepare("SELECT * FROM community_accounts ORDER BY id").all();
  const credits = db.prepare("SELECT * FROM editor_contributions ORDER BY id").all();
  let stopped = false;
  db.setAuthorizer((action) => {
    if (action === constants.SQLITE_ALTER_TABLE) {
      stopped = true;
      return constants.SQLITE_DENY;
    }
    return constants.SQLITE_OK;
  });
  assert.throws(() => rebuildAccounts(db));
  db.setAuthorizer(null);
  assert.ok(stopped);
  assert.equal(db.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  assert.equal(db.prepare("PRAGMA table_info(community_accounts)").all()[2].notnull, 1);
  assert.deepEqual(db.prepare("SELECT * FROM community_accounts ORDER BY id").all(), before);
  assert.equal(rebuildAccounts(db), true);
  assert.equal(rebuildAccounts(db), false);
  assert.deepEqual(db.prepare("SELECT * FROM community_accounts ORDER BY id").all(), before);
  assert.deepEqual(db.prepare("SELECT * FROM editor_contributions ORDER BY id").all(), credits);
  verifyOwnership(db, restored);
  db.exec("UPDATE editor_contributions SET account_id='b' WHERE id=9");
  assert.throws(() => verifyOwnership(db, restored), /Ownership mismatch/);
  db.exec("UPDATE editor_contributions SET account_id='a' WHERE id=9");
  assert.equal(db.prepare("SELECT owner FROM dependant").get().owner, "a");
  assert.equal(db.prepare("SELECT count(*) AS n FROM published_names").get().n, 3);
  db.exec("UPDATE community_accounts SET display_name='核验署名' WHERE id='a'");
  assert.equal(db.prepare("SELECT n FROM audit").get().n, 1);
  db.exec("UPDATE editor_contributions SET account_id='missing' WHERE id=9");
  assert.throws(() => verifyDatabase(db), /Orphaned/);
  db.exec("UPDATE editor_contributions SET account_id='a' WHERE id=9");
  verifyDatabase(db);
});

test("V18 · operator commands use explicit paths, stdin decisions, checked copies and redacted counts", (t) => {
  const { db, root, owner } = originalDatabase(t, "https://old.example.test");
  const execute = (command, option, input) => {
    const args = ["server/migrate-accounts.mjs", command];
    if (option) args.push(option);
    const result = spawnSync(process.execPath, args, {
      env: { DATABASE_PATH: join(root, "source.sqlite") },
      input: input && JSON.stringify(input),
      encoding: "utf8",
    });
    assert.ok(!/example\.test|public-a|local-reader|旧署名/.test(result.stdout + result.stderr));
    return result.status;
  };
  const baseline = join(root, "baseline.sqlite");
  assert.equal(execute("backup", baseline), 0);
  assert.equal(execute("backup", baseline), 1);
  for (let i = 0; i < 2; i++) {
    assert.equal(execute("expand"), 0);
    assert.equal(
      execute("review", null, {
        ...reviewRefs,
        ...owner("a"),
        purpose: "reader",
        action: "legacy",
      }),
      0,
    );
    assert.equal(execute("rebuild", join(root, "rebuild-" + i + ".sqlite")), 0);
    assert.equal(execute("verify", baseline), 0);
  }
  assert.equal(
    execute("review", null, {
      ...reviewRefs,
      ...owner("a"),
      publicId: "wrong",
      purpose: "reader",
      action: "legacy",
    }),
    2,
  );
  assert.equal(db.prepare("SELECT count(*) AS n FROM community_identity_links").get().n, 1);
  db.exec(
    "INSERT INTO community_sdk_logins(key,value,expires,provider_version) VALUES('key','flow',9999999999999,'test')",
  );
  assert.equal(execute("clear", "reader"), 0);
  assert.ok(db.prepare("SELECT 1 FROM community_sdk_logins").get());
  assert.equal(execute("clear", "admin"), 0);
  assert.equal(db.prepare("SELECT 1 FROM community_sdk_logins").get(), undefined);
  assert.equal(execute("clear", "all"), 1);
  db.exec("UPDATE editor_contributions SET account_id='b' WHERE id=7");
  assert.equal(execute("verify", baseline), 1);
});

test("V18 · explicit ownership, pending conflicts, disabled accounts and independent rollback with new credits", async (t) => {
  const old = await testIssuer({ legacy: true }),
    center = await testIssuer();
  t.after(async () => {
    await old.close();
    await center.close();
  });
  const { db, owner } = originalDatabase(t, old.issuer);
  accountTables(db);
  for (const [id, purpose] of [
    ["a", "reader"],
    ["b", "admin"],
    ["c", "reader"],
  ]) {
    assert.equal(
      reviewIdentity(db, { ...reviewRefs, ...owner(id), purpose, action: "legacy" }),
      "linked",
    );
  }
  rebuildAccounts(db);
  const credits = editorContributions(db, {
    repository: "test/repo",
    branch: "main",
    accountsOnly: true,
  });
  const snapshot = () => [credits.submissions("a"), credits.list("a.md")];
  const before = snapshot();
  const original = accounts(db, { ...old.environment(), ...old.environment("admin") });
  assert.equal(db.prepare("SELECT count(*) AS n FROM community_sessions").get().n, 0);
  const previous = await login(original);
  const started = await begin(original);
  const oldReader = await original.current(previous.headers);
  old.identity.sub = "directory-admin";
  const oldAdmin = await login(original, "admin");
  const readerOnly = accounts(db, { ...center.environment(), ...old.environment("admin") });
  assert.equal(await readerOnly.current(previous.headers), null);
  assert.ok(await readerOnly.current(oldAdmin.headers, "admin"));
  await assert.rejects(original.finish("reader", started.query, started.headers));
  const receipt = await pending(readerOnly);
  assert.equal(approve(db, receipt), "conflict");
  assert.equal(approve(db, receipt, "reader", { ...owner("a"), publicId: "public-b" }), "conflict");
  assert.equal(approve(db, receipt, "reader", owner("a")), "linked");
  assert.equal(approve(db, receipt, "reader", owner("b")), "conflict");
  const next = await login(readerOnly);
  assert.deepEqual(await readerOnly.current(next.headers), oldReader);
  assert.deepEqual(snapshot(), before);
  const both = accounts(db, { ...center.environment(), ...center.environment("admin") });
  assert.equal(await both.current(oldAdmin.headers, "admin"), null);
  assert.ok(await both.current(next.headers));
  center.identity.sub = "directory-admin";
  const admin = await login(both, "admin");
  const admitted = await both.current(admin.headers, "admin");
  assert.ok(admitted);
  assert.notEqual(admitted.id, "b");
  assert.deepEqual(snapshot(), before);
  center.identity.sub = "inactive";
  center.identity.email = "changed@example.test";
  assert.equal(approve(db, await pending(both), "reader", owner("c")), "linked");
  await assert.rejects(login(both));
  assert.equal(
    db.prepare("SELECT disabled FROM community_accounts WHERE id='c'").get().disabled,
    1,
  );
  center.identity.sub = "new";
  center.identity.email = "additional@example.test";
  const fresh = await registerReader(db, both);
  const added = await both.current(fresh.headers);
  db.prepare("UPDATE community_accounts SET display_name='新增' WHERE id=?").run(added.id);
  assert.equal(
    db.prepare("SELECT issuer FROM community_accounts WHERE id=?").get(added.id).issuer,
    null,
  );
  assert.equal(
    credits.record({
      repository: "test/repo",
      branch: "main",
      path: "new.md",
      head: "editor/" + "f".repeat(40),
      contributor: { name: "新增", email: added.email, accountId: added.id },
    }),
    201,
  );
  const reverted = accounts(db, { ...old.environment(), ...center.environment("admin") });
  assert.equal(await reverted.current(fresh.headers), null);
  assert.equal((await reverted.current(admin.headers, "admin")).id, admitted.id);
  old.identity.sub = "new";
  await assert.rejects(login(reverted));
  old.identity.sub = "local-reader";
  const restored = await login(reverted);
  assert.equal((await reverted.current(restored.headers)).id, "a");
  const originalAgain = accounts(db, { ...old.environment(), ...old.environment("admin") });
  assert.ok(await originalAgain.current(restored.headers));
  assert.equal(await originalAgain.current(admin.headers, "admin"), null);
  old.identity.sub = "directory-admin";
  assert.equal(
    (await originalAgain.current((await login(originalAgain, "admin")).headers, "admin")).id,
    "b",
  );
  assert.equal(credits.submissions(added.id).length, 1);
  assert.equal(migrationSummary(db).accounts, 4);
  assert.deepEqual(snapshot(), before);
});
