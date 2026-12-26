import { createHash, randomUUID } from "node:crypto";

export const hash = (value) => createHash("sha256").update(value).digest("hex");
export const emailKey = (value) => hash(value.trim().toLowerCase());

export function transaction(db, work) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = work();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export const accountColumns = `(
  id TEXT PRIMARY KEY, public_id TEXT NOT NULL UNIQUE, issuer TEXT, subject TEXT,
  email TEXT NOT NULL, display_name TEXT, disabled INTEGER NOT NULL DEFAULT 0,
  CHECK ((issuer IS NULL) = (subject IS NULL))
)`;

export function accountTables(db) {
  db.exec("PRAGMA foreign_keys=ON");
  transaction(db, () => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS community_accounts ${accountColumns};
      CREATE TABLE IF NOT EXISTS community_identity_links (
        id TEXT PRIMARY KEY, account_id TEXT NOT NULL REFERENCES community_accounts(id),
        purpose TEXT NOT NULL CHECK(purpose IN ('reader','admin')),
        issuer TEXT NOT NULL, subject TEXT NOT NULL,
        source TEXT NOT NULL CHECK(source IN ('legacy','authority')),
        status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','blocked')),
        operator_ref TEXT NOT NULL, batch_ref TEXT NOT NULL, evidence_ref TEXT NOT NULL,
        verified_at INTEGER NOT NULL, UNIQUE(purpose,issuer,subject),
        UNIQUE(id,account_id,purpose)
      );
      CREATE INDEX IF NOT EXISTS community_identity_owner ON community_identity_links(account_id);
      CREATE TABLE IF NOT EXISTS community_identity_reviews (
        id TEXT PRIMARY KEY, purpose TEXT NOT NULL, issuer TEXT NOT NULL, subject TEXT NOT NULL,
        client_id TEXT NOT NULL, email_key TEXT NOT NULL, observed_at INTEGER NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('pending','conflict','new','linked')),
        operator_ref TEXT, batch_ref TEXT, evidence_ref TEXT, decided_at INTEGER,
        UNIQUE(purpose,issuer,subject,client_id)
      );
      CREATE TABLE IF NOT EXISTS community_identity_decisions (
        decision_key TEXT PRIMARY KEY, review_id TEXT, owner_ref TEXT,
        purpose TEXT NOT NULL, operator_ref TEXT NOT NULL, batch_ref TEXT NOT NULL,
        evidence_ref TEXT NOT NULL, outcome TEXT NOT NULL, decided_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS community_providers (
        purpose TEXT PRIMARY KEY, version TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS community_revocations (
        purpose TEXT NOT NULL, access_id TEXT NOT NULL, observed_at INTEGER NOT NULL,
        PRIMARY KEY(purpose,access_id)
      );
      CREATE TABLE IF NOT EXISTS community_sessions (
        digest TEXT PRIMARY KEY, account_id TEXT NOT NULL, purpose TEXT NOT NULL, expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS community_session_owner ON community_sessions(account_id);
      CREATE TABLE IF NOT EXISTS community_sdk_logins (
        key TEXT PRIMARY KEY, value TEXT NOT NULL, expires INTEGER NOT NULL,
        provider_version TEXT NOT NULL, session_digest TEXT
      );
      CREATE INDEX IF NOT EXISTS community_sdk_expiry ON community_sdk_logins(expires);
      CREATE TABLE IF NOT EXISTS community_logins (
        state TEXT PRIMARY KEY, browser_hash TEXT NOT NULL, purpose TEXT NOT NULL,
        verifier TEXT NOT NULL, nonce TEXT NOT NULL, return_to TEXT NOT NULL, expires INTEGER NOT NULL
      );
    `);
    // Old tables remain readable during expansion. No pre-upgrade login is an admission.
    const extend = (table, additions) => {
      const columns = db
        .prepare(`PRAGMA table_info(${table})`)
        .all()
        .map((row) => row.name);
      for (const [name, type] of Object.entries(additions)) {
        if (!columns.includes(name)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${type}`);
      }
    };
    extend("community_logins", {
      client_id: "TEXT",
      provider_version: "TEXT",
      claimed: "INTEGER NOT NULL DEFAULT 0",
    });
    extend("community_sessions", {
      identity_link_id: "TEXT REFERENCES community_identity_links(id)",
      provider_version: "TEXT",
      access_id: "TEXT",
      last_active: "INTEGER",
      login_attempt: "TEXT",
      admin_subject: "TEXT",
      check_no: "INTEGER NOT NULL DEFAULT 0",
      failed_check: "INTEGER NOT NULL DEFAULT 0",
    });
    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS community_session_admission ON community_sessions(access_id);
      CREATE TRIGGER IF NOT EXISTS community_account_disabled AFTER UPDATE OF disabled ON community_accounts
      WHEN NEW.disabled<>0
      BEGIN DELETE FROM community_sessions WHERE account_id=OLD.id; END;
      CREATE TRIGGER IF NOT EXISTS community_link_revoked AFTER UPDATE OF
        status,account_id,purpose,issuer,subject,source ON community_identity_links
      BEGIN DELETE FROM community_sessions WHERE identity_link_id=OLD.id; END;
      CREATE TRIGGER IF NOT EXISTS community_session_revoked BEFORE INSERT ON community_sessions
      WHEN EXISTS (SELECT 1 FROM community_revocations WHERE purpose=NEW.purpose AND access_id=NEW.access_id)
      BEGIN SELECT RAISE(ABORT,'Revoked admission'); END;
      DROP TRIGGER IF EXISTS community_session_binding;
      CREATE TRIGGER IF NOT EXISTS community_session_binding_v2 BEFORE INSERT ON community_sessions
      WHEN CASE WHEN NEW.admin_subject IS NOT NULL THEN
        NEW.purpose<>'admin' OR length(NEW.admin_subject) NOT BETWEEN 1 AND 255
        OR NEW.identity_link_id IS NOT NULL OR NEW.access_id IS NULL OR NEW.access_id=''
        OR NEW.provider_version IS NULL OR NEW.last_active IS NULL
      ELSE NOT EXISTS (SELECT 1 FROM community_identity_links l JOIN community_accounts a ON a.id=l.account_id
        WHERE l.id=NEW.identity_link_id AND l.account_id=NEW.account_id AND l.purpose=NEW.purpose
        AND l.status='active' AND a.disabled=0
        AND ((l.source='authority')=(NEW.access_id IS NOT NULL))) END
      BEGIN SELECT RAISE(ABORT,'Invalid community session binding'); END;
      CREATE TABLE IF NOT EXISTS community_submission_checks (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL REFERENCES community_sessions(digest) ON DELETE CASCADE,
        expires INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS community_submission_session ON community_submission_checks(digest,expires);
    `);
  });
}

export function switchProviders(db, providers) {
  transaction(db, () => {
    db.prepare(
      "DELETE FROM community_sdk_logins WHERE provider_version IS NOT ? OR expires<=?",
    ).run(providers.admin?.version ?? "off", Date.now());
    for (const [purpose, settings] of Object.entries(providers)) {
      const version = settings?.version ?? "off";
      db.prepare(`INSERT INTO community_providers VALUES(?,?)
        ON CONFLICT(purpose) DO UPDATE SET version=excluded.version WHERE version<>excluded.version`).run(
        purpose,
        version,
      );
      for (const table of ["community_sessions", "community_logins"]) {
        db.prepare(`DELETE FROM ${table} WHERE purpose=? AND provider_version IS NOT ?`).run(
          purpose,
          version,
        );
      }
    }
  });
}

export function activeProvider(db, purpose, provider) {
  return Boolean(
    db
      .prepare("SELECT 1 FROM community_providers WHERE purpose=? AND version=?")
      .get(purpose, provider.version),
  );
}

function validRef(value) {
  return typeof value === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(value);
}

function findLink(db, purpose, issuer, subject) {
  return db
    .prepare(`SELECT * FROM community_identity_links
    WHERE purpose=? AND issuer=? AND subject=?`)
    .get(purpose, issuer, subject);
}

function insertLink(db, accountId, target, source, refs, now) {
  return db
    .prepare(`INSERT INTO community_identity_links
    (id,account_id,purpose,issuer,subject,source,operator_ref,batch_ref,evidence_ref,verified_at)
    VALUES(?,?,?,?,?,?,?,?,?,?) RETURNING *`)
    .get(
      randomUUID(),
      accountId,
      target.purpose,
      target.issuer,
      target.subject,
      source,
      refs.operator,
      refs.batch,
      refs.evidence,
      now,
    );
}

// A verified OIDC result is evidence about the *new* subject only. Never use an
// email match to choose an owner, or a missing match as proof of a new account.
export function resolveLogin(db, settings, subject, email, now) {
  const { purpose, issuer, clientId, mode } = settings;
  const existing = findLink(db, purpose, issuer, subject);
  if (existing) {
    if (existing.status !== "active" || existing.source !== mode) return {};
    const owner = db
      .prepare("SELECT disabled FROM community_accounts WHERE id=?")
      .get(existing.account_id);
    if (!owner || owner.disabled) return {};
    if (purpose === "reader") {
      db.prepare("UPDATE community_accounts SET email=? WHERE id=?").run(
        email,
        existing.account_id,
      );
    }
    return { link: existing };
  }
  if (mode === "legacy" || purpose !== "reader") return {};

  const key = emailKey(email);
  const review = db
    .prepare(`INSERT INTO community_identity_reviews
    (id,purpose,issuer,subject,client_id,email_key,observed_at,status)
    VALUES(?,?,?,?,?,?,?,'pending')
    ON CONFLICT(purpose,issuer,subject,client_id) DO UPDATE SET
      observed_at=excluded.observed_at, email_key=excluded.email_key,
      id=CASE WHEN email_key<>excluded.email_key OR (status='new' AND decided_at+86400000<=excluded.observed_at)
        THEN excluded.id ELSE id END,
      status=CASE WHEN email_key<>excluded.email_key OR (status='new' AND decided_at+86400000<=excluded.observed_at)
        THEN 'pending' ELSE status END
    RETURNING *`)
    .get(randomUUID(), purpose, issuer, subject, clientId, key, now);

  if (review.status !== "new") return { reviewId: review.id };
  if (knownEmail(db, key)) {
    db.prepare("UPDATE community_identity_reviews SET status='conflict' WHERE id=?").run(review.id);
    return { reviewId: review.id };
  }
  const accountId = randomUUID();
  db.prepare("INSERT INTO community_accounts(id,public_id,email) VALUES(?,?,?)").run(
    accountId,
    randomUUID(),
    email,
  );
  const link = insertLink(
    db,
    accountId,
    review,
    "authority",
    { operator: review.operator_ref, batch: review.batch_ref, evidence: review.evidence_ref },
    now,
  );
  db.prepare("UPDATE community_identity_reviews SET status='linked' WHERE id=?").run(review.id);
  return { link };
}

function knownEmail(db, key) {
  for (const row of db.prepare("SELECT email FROM community_accounts").iterate()) {
    if (emailKey(row.email) === key) return true;
  }
  return false;
}

export class RebuildRequired extends Error {
  constructor() {
    super("Rebuild community_accounts before approving a new reader");
  }
}

// Offline operator interface. Old ownership is pinned by both business keys
// and the original identity (or an independently verified active link).
export function reviewIdentity(db, input, now = Date.now()) {
  const { action, purpose, operator, batch, evidence, accountId, publicId, reviewId, original } =
    input;
  if (
    ![operator, batch, evidence].every(validRef) ||
    !["reader", "admin"].includes(purpose) ||
    (purpose === "admin" && action !== "legacy") ||
    !["legacy", "link", "new-reader"].includes(action)
  )
    throw new Error("Invalid review");
  return transaction(db, () => {
    // Do not cache a schema failure as an identity conflict. The operator can
    // submit the same evidence again after rebuilding the parent table.
    if (action === "new-reader" && purpose === "reader") {
      const columns = db.prepare("PRAGMA table_xinfo(community_accounts)").all();
      if (
        !["issuer", "subject"].every((name) =>
          columns.some((column) => column.name === name && !column.notnull),
        )
      )
        throw new RebuildRequired();
    }
    const decisionKey = hash(
      JSON.stringify([
        action,
        purpose,
        operator,
        batch,
        evidence,
        accountId,
        publicId,
        reviewId,
        original?.issuer,
        original?.subject,
        original?.linkId,
      ]),
    );
    const previous = db
      .prepare("SELECT outcome FROM community_identity_decisions WHERE decision_key=?")
      .get(decisionKey);
    if (previous) return previous.outcome;
    const review =
      action !== "legacy" &&
      validRef(reviewId) &&
      db
        .prepare("SELECT * FROM community_identity_reviews WHERE id=? AND purpose=?")
        .get(reviewId, purpose);
    const record = (outcome) => {
      db.prepare("INSERT INTO community_identity_decisions VALUES(?,?,?,?,?,?,?,?,?)").run(
        decisionKey,
        review?.id ?? null,
        typeof accountId === "string" ? accountId : null,
        purpose,
        operator,
        batch,
        evidence,
        outcome,
        now,
      );
      if (review && review.status !== "linked" && outcome !== "missing") {
        db.prepare(`UPDATE community_identity_reviews SET status=?, operator_ref=?, batch_ref=?,
          evidence_ref=?, decided_at=? WHERE id=?`).run(
          outcome,
          operator,
          batch,
          evidence,
          now,
          review.id,
        );
      }
      return outcome;
    };
    if (action !== "legacy" && !review) return record("missing");
    if (review && review.observed_at + 86400_000 <= now) return record("missing");
    if (action === "new-reader") {
      if (
        purpose !== "reader" ||
        accountId ||
        publicId ||
        original ||
        !["pending", "new"].includes(review.status) ||
        knownEmail(db, review.email_key) ||
        findLink(db, purpose, review.issuer, review.subject)
      )
        return record("conflict");
      return record("new");
    }
    const owner =
      typeof accountId === "string" &&
      db.prepare("SELECT * FROM community_accounts WHERE id=?").get(accountId);
    if (!owner || !original) return record("missing");
    if (owner.public_id !== publicId) return record("conflict");
    if (original.linkId && action === "link") {
      if (
        !db
          .prepare(
            "SELECT 1 FROM community_identity_links WHERE id=? AND account_id=? AND status='active'",
          )
          .get(original.linkId, accountId)
      )
        return record("conflict");
    } else if (
      !owner.issuer ||
      !owner.subject ||
      owner.issuer !== original.issuer ||
      owner.subject !== original.subject
    )
      return record("conflict");

    const target = review || { purpose, issuer: owner.issuer, subject: owner.subject };
    const source = review ? "authority" : "legacy";
    const existing = findLink(db, purpose, target.issuer, target.subject);
    if (existing) {
      return record(
        existing.account_id === owner.id &&
          existing.status === "active" &&
          existing.source === source
          ? "linked"
          : "conflict",
      );
    }
    // Do not silently replace another subject on this application.
    if (
      db
        .prepare(`SELECT 1 FROM community_identity_links
      WHERE account_id=? AND purpose=? AND issuer=? AND status='active'`)
        .get(accountId, purpose, target.issuer)
    )
      return record("conflict");
    insertLink(db, accountId, target, source, input, now);
    return record("linked");
  });
}
