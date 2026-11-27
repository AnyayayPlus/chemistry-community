import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { editorContributions } from "../server/editor-contributions.mjs";

test("only a verified merged file earns credit, aggregated by private identity across retries and restarts", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "editor-attribution-"));
  const file = join(dir, "community.sqlite");
  let db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const repository = "Test/Notes";
  const base = { repo: { full_name: repository }, ref: "master" };
  const entry = {
    repository,
    branch: base.ref,
    head: "editor/" + "a".repeat(40),
    path: "01 第一章/文档.md",
    contributor: { name: "小林", email: "Lin@example.test" },
  };
  const pulls = new Map();
  const files = new Map();
  const privateToken = "local-test-token";
  const options = {
    repository,
    token: privateToken,
    request: async (url) => {
      const { pathname, searchParams } = new URL(url);
      const head = searchParams.get("head");
      if (head)
        return Response.json([...pulls.values()].filter((pr) => head === "Test:" + pr.head.ref));
      const [, number, listFiles] = pathname.match(/\/pulls\/(\d+)(\/files)?$/);
      return Response.json(listFiles ? files.get(+number) : pulls.get(+number));
    },
  };
  let service = editorContributions(db, options);
  assert.equal(service.authorized(), false);
  assert.equal(service.authorized("Bearer " + privateToken), true);
  assert.equal(service.record({ ...entry, repository: "Other/Notes" }), 422);
  assert.equal(service.record({ ...entry, path: "../secret.md" }), 422);
  assert.equal(service.record(entry), 201);
  assert.equal(service.record(entry), 200);
  assert.equal(
    service.record({ ...entry, contributor: { ...entry.contributor, name: "other" } }),
    409,
  );
  const pull = {
    number: 1,
    head: { ref: entry.head, repo: base.repo },
    base,
    state: "open",
    merged_at: null,
  };
  pulls.set(1, pull);
  await service.sync(1);
  assert.deepEqual(service.list(null), []);
  pull.state = "closed";
  await service.sync(1e6);
  assert.deepEqual(service.list(null), []);
  pull.merged_at = "2026-11-28T00:00:00Z";
  files.set(1, [{ filename: entry.path, status: "modified", changes: 2 }]);
  db.close();
  db = new DatabaseSync(file);
  service = editorContributions(db, options);
  await service.sync(1e9);
  const second = {
    ...entry,
    head: "editor/" + "b".repeat(40),
    path: "02 第二章/其他.md",
    contributor: { name: "林同学", email: "lin@example.test" },
  };
  assert.equal(service.record(second), 201);
  pulls.set(2, {
    ...pull,
    number: 2,
    head: { ...pull.head, ref: second.head },
    merged_at: "2026-11-29T00:00:00Z",
  });
  files.set(2, [{ filename: second.path, status: "modified", changes: 2 }]);
  const removed = { ...entry, head: "editor/" + "c".repeat(40), path: "无关.md" };
  assert.equal(service.record(removed), 201);
  pulls.set(3, { ...pull, number: 3, head: { ...pull.head, ref: removed.head } });
  files.set(3, files.get(1));
  await service.sync(2e9);
  await service.sync(3e9);
  assert.deepEqual(
    service.list(null).map((r) => [r.name, r.contributions]),
    [["林同学", 2]],
  );
  assert.deepEqual(
    service.list(entry.path).map((r) => [r.name, r.contributions]),
    [["小林", 1]],
  );
  assert.deepEqual(service.list(removed.path), []);
  assert.deepEqual(Object.keys(service.list(null)[0]).sort(), ["contributions", "id", "name"]);
});
