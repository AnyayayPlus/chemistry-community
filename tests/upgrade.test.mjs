import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { editorContributions } from "../server/editor-contributions.mjs";

test("existing lists and unverified bylines survive upgrading an old community database twice", () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`CREATE TABLE entries(id INTEGER PRIMARY KEY, name TEXT);
      INSERT INTO entries VALUES(8,'旧名单');
      CREATE TABLE editor_contributions(id INTEGER PRIMARY KEY,repository TEXT NOT NULL,branch TEXT NOT NULL,
      head TEXT NOT NULL,source_path TEXT NOT NULL,name TEXT NOT NULL,email TEXT NOT NULL,account_id TEXT,
      pr INTEGER,merged_path TEXT,merged_at TEXT,settled INTEGER NOT NULL DEFAULT 0,next_check INTEGER NOT NULL DEFAULT 0,
      UNIQUE(repository,branch,head));
      INSERT INTO editor_contributions VALUES(7,'org/notes','main','old','a.md','历史署名','old@example.test',
      NULL,12,'a.md','2024-01-01',1,0)`);
    const options = { repository: "org/notes", branch: "main" };
    editorContributions(db, options);
    const credits = editorContributions(db, options);
    db.prepare(
      "INSERT INTO community_accounts(id,public_id,issuer,subject,email,display_name) VALUES(?,?,?,?,?,?)",
    ).run("account", "public", "issuer", "subject", "old@example.test", "今天的读者");
    assert.equal(db.prepare("SELECT name FROM entries WHERE id=8").get().name, "旧名单");
    assert.deepEqual(
      credits.list().map((r) => [r.id, r.name, r.contributions]),
      [[7, "历史署名", 1]],
    );
    assert.deepEqual(credits.submissions("account"), []);
    const old = db.prepare("SELECT account_id,email FROM editor_contributions WHERE id=7").get();
    assert.equal(old.account_id, null);
    assert.equal(old.email, "old@example.test");
  } finally {
    db.close();
  }
});
