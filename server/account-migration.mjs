import { DatabaseSync, backup } from "node:sqlite";
import { createHash } from "node:crypto";
import { openSync, closeSync, unlinkSync } from "node:fs";
import { accountColumns, transaction } from "./account-store.mjs";

const exists = (db, name) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name));
const count = (db, query) => db.prepare(`SELECT COUNT(*) AS n FROM ${query}`).get().n;

export function verifyDatabase(db) {
  if (
    db.prepare("PRAGMA integrity_check").get().integrity_check !== "ok" ||
    db.prepare("PRAGMA foreign_key_check").get()
  )
    throw new Error("Database check failed");
  if (exists(db, "community_accounts")) {
    if (
      db
        .prepare(`SELECT 1 FROM community_accounts WHERE id IS NULL OR public_id IS NULL
       OR (issuer IS NULL)<>(subject IS NULL)`)
        .get()
    )
      throw new Error("Invalid account");
    if (
      exists(db, "editor_contributions") &&
      db
        .prepare(`SELECT 1 FROM editor_contributions c
        LEFT JOIN community_accounts a ON a.id=c.account_id
        WHERE c.account_id IS NOT NULL AND a.id IS NULL`)
        .get()
    )
      throw new Error("Orphaned contribution");
  }
  if (exists(db, "community_identity_links")) {
    if (
      db
        .prepare(`SELECT 1 FROM community_sessions s LEFT JOIN community_identity_links l
        ON l.id=s.identity_link_id AND l.account_id=s.account_id AND l.purpose=s.purpose
        WHERE s.identity_link_id IS NOT NULL AND l.id IS NULL`)
        .get()
    )
      throw new Error("Invalid session owner");
    if (
      db
        .prepare(`SELECT 1 FROM community_identity_links l JOIN community_accounts a ON a.id=l.account_id
        WHERE l.source='legacy' AND (l.issuer IS NOT a.issuer OR l.subject IS NOT a.subject)`)
        .get()
    )
      throw new Error("Invalid legacy owner");
  }
}

// Compare every value, including the credit's original owner, pending PR state
// and merged path. No personal data or digest leaves the migration process.
function snapshot(db) {
  const digest = createHash("sha256");
  function include(sql) {
    for (const row of db.prepare(sql).iterate()) digest.update(JSON.stringify(row) + "\n");
  }
  include(`SELECT type,name,tbl_name,sql FROM sqlite_schema WHERE sql IS NOT NULL
    AND name<>'community_accounts' ORDER BY type,name`);
  for (const { name } of db
    .prepare(`SELECT name FROM sqlite_schema
       WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name`)
    .all()) {
    digest.update(name);
    include(`SELECT * FROM "${name.replaceAll('"', '""')}" ORDER BY rowid`);
  }
  return digest.digest("hex");
}

export async function backupDatabase(db, destination) {
  if (!destination || destination === ":memory:") throw new Error("Missing backup destination");
  closeSync(openSync(destination, "wx", 0o600));
  try {
    await backup(db, destination);
    const copy = new DatabaseSync(destination, { readOnly: true });
    try {
      verifyDatabase(copy);
      if (snapshot(db) !== snapshot(copy)) throw new Error("Backup mismatch");
    } finally {
      copy.close();
    }
  } catch (error) {
    unlinkSync(destination);
    throw error;
  }
}

// Check an expanded/rolled-back database against an earlier trusted snapshot.
// Added rows and legitimate review progress are permitted. No identifier is printed.
export function verifyOwnership(db, baseline) {
  verifyDatabase(db);
  verifyDatabase(baseline);
  for (const [table, fields] of Object.entries({
    community_accounts: ["id", "public_id", "issuer", "subject", "disabled", "display_name"],
    community_identity_links: ["id", "account_id", "purpose", "issuer", "subject", "source"],
    editor_contributions: [
      "id",
      "repository",
      "branch",
      "head",
      "source_path",
      "account_id",
      "name",
      "email",
    ],
  })) {
    if (!exists(baseline, table)) continue;
    const same = db.prepare(
      `SELECT 1 FROM ${table} WHERE ${fields.map((field) => field + " IS ?").join(" AND ")}`,
    );
    for (const previous of baseline.prepare(`SELECT ${fields.join(",")} FROM ${table}`).iterate()) {
      if (!same.get(...fields.map((field) => previous[field])))
        throw new Error("Ownership mismatch");
    }
  }
}

export function rebuildAccounts(db) {
  verifyDatabase(db);
  const columns = db.prepare("PRAGMA table_xinfo(community_accounts)").all();
  if (
    !exists(db, "community_identity_links") ||
    columns.map((c) => c.name).join(",") !==
      "id,public_id,issuer,subject,email,display_name,disabled"
  )
    throw new Error("Unsupported schema or missing expansion");
  if (!columns[2].notnull && !columns[3].notnull) return false;
  if (
    db.prepare("PRAGMA foreign_key_list(community_accounts)").get() ||
    db
      .prepare("PRAGMA index_list(community_accounts)")
      .all()
      .filter((row) => row.origin === "u").length !== 2
  )
    throw new Error("Unexpected account constraints");
  if (!columns[2].notnull || !columns[3].notnull) throw new Error("Partial migration");
  const foreignKeys = db.prepare("PRAGMA foreign_keys").get().foreign_keys;
  const legacy = db.prepare("PRAGMA legacy_alter_table").get().legacy_alter_table;
  try {
    // Disable FK actions *before* beginning. Dropping a live parent with
    // actions enabled could cascade into dependent tables.
    db.exec("PRAGMA foreign_keys=OFF; PRAGMA legacy_alter_table=ON");
    if (db.prepare("PRAGMA foreign_keys").get().foreign_keys) throw new Error("Database busy");
    transaction(db, () => {
      const before = snapshot(db);
      const objects = db
        .prepare(`SELECT sql FROM sqlite_schema WHERE tbl_name='community_accounts'
        AND type IN ('index','trigger') AND sql IS NOT NULL ORDER BY rowid`)
        .all();
      db.exec(`CREATE TABLE community_accounts_next ${accountColumns};
        INSERT INTO community_accounts_next (rowid,id,public_id,issuer,subject,email,display_name,disabled)
          SELECT rowid,id,public_id,issuer,subject,email,display_name,disabled FROM community_accounts;
        DROP TABLE community_accounts;
        ALTER TABLE community_accounts_next RENAME TO community_accounts;`);
      for (const { sql } of objects) db.exec(sql);
      verifyDatabase(db);
      if (snapshot(db) !== before) throw new Error("Migration changed existing data");
    });
  } finally {
    db.exec(`PRAGMA legacy_alter_table=${legacy}; PRAGMA foreign_keys=${foreignKeys}`);
  }
  verifyDatabase(db);
  return true;
}

export function migrationSummary(db) {
  verifyDatabase(db);
  return {
    accounts: count(db, "community_accounts"),
    disabled: count(db, "community_accounts WHERE disabled<>0"),
    legacyUnassigned: count(
      db,
      `community_accounts a WHERE a.issuer IS NOT NULL AND NOT EXISTS (
      SELECT 1 FROM community_identity_links l WHERE l.account_id=a.id AND l.source='legacy')`,
    ),
    links: db
      .prepare(
        "SELECT purpose,status,COUNT(*) AS count FROM community_identity_links GROUP BY purpose,status",
      )
      .all(),
    reviews: db
      .prepare(
        "SELECT purpose,status,COUNT(*) AS count FROM community_identity_reviews GROUP BY purpose,status",
      )
      .all(),
    decisions: db
      .prepare(
        "SELECT outcome,COUNT(*) AS count FROM community_identity_decisions GROUP BY outcome",
      )
      .all(),
    contributions: exists(db, "editor_contributions") ? count(db, "editor_contributions") : 0,
  };
}
