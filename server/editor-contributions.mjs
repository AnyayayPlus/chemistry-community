import { createHash, timingSafeEqual } from "node:crypto";

import { accountTables, containsControl } from "./accounts.mjs";

const minute = 60_000;
const sha = (value) => createHash("sha256").update(value).digest();

export function editorContributions(
  db,
  {
    repository = "AnyayayPlus/Chemistry-Note",
    branch = "master",
    token,
    githubToken,
    request = fetch,
    accountsOnly = false,
  } = {},
) {
  accountTables(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS editor_contributions (
      id INTEGER PRIMARY KEY,
      repository TEXT NOT NULL,
      branch TEXT NOT NULL,
      head TEXT NOT NULL,
      source_path TEXT NOT NULL,
      name TEXT NOT NULL,
      email TEXT NOT NULL,
      account_id TEXT,
      pr INTEGER,
      merged_path TEXT,
      merged_at TEXT,
      settled INTEGER NOT NULL DEFAULT 0,
      next_check INTEGER NOT NULL DEFAULT 0,
      UNIQUE(repository, branch, head)
    );
    CREATE INDEX IF NOT EXISTS editor_due
      ON editor_contributions(repository, branch, settled, next_check);
    CREATE INDEX IF NOT EXISTS editor_merged_files
      ON editor_contributions(repository, branch, merged_path) WHERE merged_at IS NOT NULL;
  `);
  db.exec("BEGIN IMMEDIATE");
  try {
    const columns = db
      .prepare("PRAGMA table_info(editor_contributions)")
      .all()
      .map((row) => row.name);
    if (!columns.includes("review_state"))
      db.exec(
        "ALTER TABLE editor_contributions ADD COLUMN review_state TEXT NOT NULL DEFAULT 'pending'",
      );
    if (!columns.includes("created_at"))
      db.exec("ALTER TABLE editor_contributions ADD COLUMN created_at TEXT");
    db.exec(
      "CREATE INDEX IF NOT EXISTS editor_account ON editor_contributions(account_id, repository, branch)",
    );
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
  const scope = [repository, branch];
  const authorized = (header) =>
    Boolean(token) &&
    typeof header === "string" &&
    timingSafeEqual(sha(header), sha("Bearer " + token));

  function record(input) {
    const { head, path, contributor } = input ?? {};
    const account =
      typeof contributor?.accountId === "string" &&
      db
        .prepare("SELECT id,display_name,disabled FROM community_accounts WHERE id=?")
        .get(contributor.accountId);
    if (accountsOnly && (!account || !account.display_name || account.disabled)) return 422;
    if (
      input?.repository !== repository ||
      input.branch !== branch ||
      typeof head !== "string" ||
      !/^editor\/[a-f0-9]{40}$/.test(head) ||
      typeof path !== "string" ||
      path.length > 2048 ||
      !path.endsWith(".md") ||
      /[\\:%?#]/.test(path) ||
      containsControl(path) ||
      path.split("/").some((part) => !part || part.startsWith(".")) ||
      typeof contributor?.name !== "string" ||
      !contributor.name.trim() ||
      contributor.name.length > 80 ||
      containsControl(contributor.name) ||
      typeof contributor.email !== "string" ||
      contributor.email.length > 254 ||
      containsControl(contributor.email) ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(contributor.email) ||
      (contributor.accountId !== undefined &&
        (typeof contributor.accountId !== "string" ||
          !contributor.accountId ||
          contributor.accountId.length > 255))
    )
      return 422;
    const values = [
      path,
      account?.display_name || contributor.name.trim(),
      account ? "" : contributor.email.toLowerCase(),
      contributor.accountId ?? null,
    ];
    const inserted = db
      .prepare(
        "INSERT INTO editor_contributions(repository,branch,head,source_path,name,email,account_id,created_at) VALUES(?,?,?,?,?,?,?,CURRENT_TIMESTAMP) ON CONFLICT(repository,branch,head) DO NOTHING",
      )
      .run(...scope, head, ...values);
    if (inserted.changes) return 201;
    if (account) {
      return db
        .prepare(
          "SELECT 1 FROM editor_contributions WHERE repository=? AND branch=? AND head=? AND source_path=? AND account_id=?",
        )
        .get(...scope, head, path, account.id)
        ? 200
        : 409;
    }
    const same = db
      .prepare(
        "SELECT 1 FROM editor_contributions WHERE repository=? AND branch=? AND head=? AND source_path=? AND name=? AND email=? AND account_id IS ?",
      )
      .get(...scope, head, ...values);
    return same ? 200 : 409;
  }

  function list(path = null) {
    const fileFilter = path === null ? "" : "AND merged_path = ?";
    const rows = db.prepare(`
      WITH credits AS (
        SELECT c.id, COALESCE(a.display_name, c.name) AS name, merged_at,
          COALESCE('account:' || account_id, 'email:' || c.email) AS person
        FROM editor_contributions c LEFT JOIN community_accounts a ON a.id=c.account_id
        WHERE repository = ? AND branch = ? AND merged_at IS NOT NULL ${fileFilter}
      ), ranked AS (
        SELECT name,
          MIN(id) OVER (PARTITION BY person) AS id,
          COUNT(*) OVER (PARTITION BY person) AS contributions,
          ROW_NUMBER() OVER (PARTITION BY person ORDER BY merged_at DESC, id DESC) AS rank
        FROM credits
      )
      SELECT id, name, contributions FROM ranked WHERE rank = 1 ORDER BY contributions DESC, id
    `);
    return rows.all(...scope, ...(path === null ? [] : [path]));
  }

  function submissions(accountId, publicOnly = false) {
    const onlyMerged = publicOnly ? "AND merged_at IS NOT NULL" : "";
    return db
      .prepare(`SELECT source_path, merged_path, pr, created_at, merged_at,
      CASE WHEN merged_at IS NOT NULL THEN 'merged' ELSE review_state END AS state
      FROM editor_contributions WHERE repository=? AND branch=? AND account_id=? ${onlyMerged}
      ORDER BY COALESCE(merged_at, created_at) DESC, id DESC`)
      .all(...scope, accountId);
  }

  let pausedUntil = 0;
  const api = "https://api.github.com/repos/" + repository + "/pulls";
  async function github(suffix) {
    const response = await request(api + suffix, {
      headers: {
        accept: "application/vnd.github+json",
        ...(githubToken ? { authorization: "Bearer " + githubToken } : {}),
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (
      response.status === 429 ||
      response.headers.get("x-ratelimit-remaining") === "0" ||
      response.headers.has("retry-after")
    ) {
      pausedUntil = Math.max(
        Date.now() + minute,
        Number(response.headers.get("x-ratelimit-reset")) * 1000,
        Date.now() + Number(response.headers.get("retry-after") || 0) * 1000,
      );
    }
    if (!response.ok) throw new Error("GitHub returned " + response.status);
    return response.json();
  }

  async function update(row, now) {
    const query = new URLSearchParams({
      state: "all",
      base: branch,
      head: repository.split("/")[0] + ":" + row.head,
    });
    const pulls = row.pr ? [await github("/" + row.pr)] : await github("?" + query);
    const pr = pulls.find(
      (p) =>
        p.head?.ref === row.head &&
        p.head?.repo?.full_name === repository &&
        p.base?.ref === branch &&
        p.base?.repo?.full_name === repository,
    );
    if (!pr) {
      // The reservation can reach SQLite before GitHub has created the PR.
      const delay = row.next_check ? 60 * minute : minute;
      db.prepare(
        "UPDATE editor_contributions SET pr=NULL,next_check=? WHERE id=? AND settled=0",
      ).run(now + delay, row.id);
      return;
    }
    if (!pr.merged_at) {
      db.prepare(
        "UPDATE editor_contributions SET pr=?,review_state=?,next_check=? WHERE id=? AND settled=0",
      ).run(
        pr.number,
        pr.state === "closed" ? "closed" : "open",
        now + (pr.state === "closed" ? 24 * 60 : 3) * minute,
        row.id,
      );
      return;
    }
    let matched;
    for (let page = 1; page <= 30; page++) {
      const files = await github("/" + pr.number + "/files?per_page=100&page=" + page);
      matched = files.find(
        (f) =>
          f.status !== "removed" &&
          f.changes > 0 &&
          (f.filename === row.source_path || f.previous_filename === row.source_path),
      );
      if (matched || files.length < 100) break;
    }
    db.prepare(
      "UPDATE editor_contributions SET pr=?,merged_at=?,merged_path=?,review_state=?,settled=1 WHERE id=? AND settled=0",
    ).run(
      pr.number,
      matched ? pr.merged_at : null,
      matched?.filename ?? null,
      matched ? "merged" : "excluded",
      row.id,
    );
  }

  let running = false;
  async function sync(now = Date.now()) {
    if (running || now < pausedUntil) return;
    running = true;
    try {
      const due = db
        .prepare(
          "SELECT * FROM editor_contributions WHERE repository=? AND branch=? AND settled=0 AND next_check<=? ORDER BY next_check,id LIMIT 8",
        )
        .all(...scope, now);
      for (const row of due) {
        if (now < pausedUntil) break;
        try {
          await update(row, now);
        } catch {
          db.prepare("UPDATE editor_contributions SET next_check=? WHERE id=? AND settled=0").run(
            now + 3 * minute,
            row.id,
          );
          console.warn("Editor contribution merge check will retry", row.id);
        }
      }
    } finally {
      running = false;
    }
  }
  return { authorized, record, list, sync, submissions };
}
