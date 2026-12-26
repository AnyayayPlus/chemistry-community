import { fork } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { request } from "node:http";

export async function serveCommunity(t, env, cwd) {
  const root = mkdtempSync(join(tmpdir(), "cc-local-"));
  const file = join(root, "community.sqlite");
  const child = fork(new URL("./loopback.mjs", import.meta.url), [], {
    env: { ...env, HOST: "127.0.0.1", PORT: "0", DATABASE_PATH: file },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
    execArgv: [],
    cwd,
  });
  let db;
  t.after(async () => {
    db?.close();
    if (child.exitCode === null && !child.signalCode) {
      const stopped = once(child, "exit");
      child.kill();
      await stopped;
    }
    rmSync(root, { recursive: true, force: true });
  });
  const info = await Promise.race([once(child, "message"), once(child, "exit")]);
  if (!info[0]?.port) throw new Error("Community service failed to start");
  const port = info[0].port;
  db = new DatabaseSync(file);
  db.exec("PRAGMA busy_timeout=5000");
  const origin = "http://127.0.0.1:" + port;
  const send = (site, path, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = request(
        origin + path,
        { method, headers: { host: new URL(site).host, ...headers } },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (part) => {
            text += part;
          });
          res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, text }));
        },
      );
      req.on("error", reject);
      req.end(body);
    });
  return { db, port, origin, send };
}
