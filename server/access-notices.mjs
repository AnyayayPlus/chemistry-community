import { DatabaseSync } from "node:sqlite";
import { existsSync } from "node:fs";
import { transaction } from "./account-store.mjs";
import { serviceAccess } from "./authority-access.mjs";

const uuid = (value) =>
  typeof value === "string" && /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(value);

function validItem(item) {
  return (
    item &&
    Object.keys(item).length === 3 &&
    uuid(item.id) &&
    typeof item.accessId === "string" &&
    /^acc_[\w-]{8,96}$/.test(item.accessId) &&
    typeof item.lease === "string" &&
    item.lease.length > 0 &&
    item.lease.length <= 1024
  );
}

export async function consumeNotices(db, purpose, access) {
  const result = await access.claim();
  if (
    !["admin", "reader"].includes(purpose) ||
    !Array.isArray(result?.items) ||
    result.items.length > 25 ||
    Object.keys(result).length !== 1 ||
    !result.items.every(validItem)
  )
    throw new Error("Invalid revocation notice");
  const removed = transaction(db, () => {
    const now = Date.now();
    db.prepare("DELETE FROM community_revocations WHERE observed_at<=?").run(now - 7 * 86400_000);
    const mark = db.prepare("INSERT OR IGNORE INTO community_revocations VALUES(?,?,?)");
    const remove = db.prepare("DELETE FROM community_sessions WHERE purpose=? AND access_id=?");
    let changed = 0;
    for (const { accessId } of result.items) {
      // The notice can overtake the callback between exchange and local commit.
      mark.run(purpose, accessId, now);
      changed += remove.run(purpose, accessId).changes;
    }
    return changed;
  });
  for (const { id, lease } of result.items) await access.ack(id, lease);
  return { acknowledged: result.items.length, removed };
}

if (import.meta.main) {
  let db;
  try {
    const file = process.env.DATABASE_PATH;
    const purpose = process.argv[2];
    const access = serviceAccess(process.env, purpose);
    if (!file || !existsSync(file)) throw new Error("Explicit database required");
    db = new DatabaseSync(file);
    db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
    console.log(JSON.stringify(await consumeNotices(db, purpose, access)));
  } catch {
    console.error("Notice processing failed. Unacknowledged notices can be redelivered.");
    process.exitCode = 1;
  } finally {
    db?.close();
  }
}
