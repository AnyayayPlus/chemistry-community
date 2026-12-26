import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";
import { accountTables, RebuildRequired, reviewIdentity, transaction } from "./account-store.mjs";
import {
  backupDatabase,
  migrationSummary,
  rebuildAccounts,
  verifyOwnership,
} from "./account-migration.mjs";

const [command, option] = process.argv.slice(2);
const file = process.env.DATABASE_PATH;
let db;
try {
  if (!file || !existsSync(file)) throw new Error("Explicit existing database required");
  db = new DatabaseSync(file, { readOnly: command === "verify" || command === "backup" });
  db.exec("PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON");
  if (command === "backup") {
    await backupDatabase(db, option);
    console.log("Backup verified");
  } else {
    switch (command) {
      case "expand":
        accountTables(db);
        break;
      case "rebuild":
        await backupDatabase(db, option);
        rebuildAccounts(db);
        break;
      case "review": {
        const result = reviewIdentity(db, JSON.parse(readFileSync(0, "utf8")));
        console.log(result);
        if (result === "missing" || result === "conflict") process.exitCode = 2;
        break;
      }
      case "clear":
        if (!["reader", "admin"].includes(option)) throw new Error("Missing purpose");
        transaction(db, () => {
          db.prepare("DELETE FROM community_logins WHERE purpose=?").run(option);
          db.prepare("DELETE FROM community_sessions WHERE purpose=?").run(option);
          if (
            option === "admin" &&
            db
              .prepare(
                "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='community_sdk_logins'",
              )
              .get()
          )
            db.exec("DELETE FROM community_sdk_logins");
          db.prepare("DELETE FROM community_providers WHERE purpose=?").run(option);
        });
        break;
      case "verify":
        if (option) {
          const baseline = new DatabaseSync(option, { readOnly: true });
          try {
            verifyOwnership(db, baseline);
          } finally {
            baseline.close();
          }
        }
        break;
      default:
        throw new Error("Unknown operation");
    }
    console.log(JSON.stringify(migrationSummary(db)));
  }
} catch (error) {
  console.error(
    error instanceof RebuildRequired
      ? error.message
      : "Account maintenance failed. Check command, isolated database and review inputs.",
  );
  process.exitCode = 1;
} finally {
  db?.close();
}
