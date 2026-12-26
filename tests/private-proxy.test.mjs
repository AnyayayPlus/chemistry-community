import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { request } from "node:https";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { privateProxy } from "../server/private-proxy.mjs";

const admin = "https://admin.example.test";
const recovery = "https://rescue.example.test";
const proof = randomBytes(32).toString("base64url");

function pair(folder, name, usage) {
  const cert = join(folder, name + ".crt");
  const key = join(folder, name + ".key");
  execFileSync(
    "openssl",
    [
      "req",
      "-new",
      "-x509",
      "-nodes",
      "-days",
      "1",
      "-newkey",
      "ec",
      "-pkeyopt",
      "ec_paramgen_curve:P-256",
      "-subj",
      "/CN=" + name,
      "-addext",
      "subjectAltName=DNS:" + name,
      "-addext",
      "extendedKeyUsage=" + usage,
      "-out",
      cert,
      "-keyout",
      key,
    ],
    { stdio: "ignore" },
  );
  return { cert: readFileSync(cert), key: readFileSync(key) };
}

test("private community proxy authenticates the edge and isolates password recovery", async (t) => {
  const folder = mkdtempSync(join(tmpdir(), "cc-edge-"));
  t.after(() => rmSync(folder, { recursive: true, force: true }));
  const server = pair(folder, "community-gate", "serverAuth");
  const edge = pair(folder, "edge", "clientAuth");
  const other = pair(folder, "other", "clientAuth");
  const seen = [];
  const app = createServer(async (req, res) => {
    let input = "";
    for await (const chunk of req) input += chunk;
    seen.push({ headers: req.headers, url: req.url, input });
    res.writeHead(303, {
      "Set-Cookie": ["one=1; Secure", "two=2; Secure"],
      Location: "/",
      "X-Community-Ingress": "not-for-browser",
    });
    res.end();
  });
  app.listen(0, "127.0.0.1");
  t.after(() => app.close());
  await once(app, "listening");
  const options = {
    tls: { ...server, ca: edge.cert },
    admin,
    recovery,
    proof,
    port: app.address().port,
  };
  assert.throws(() => privateProxy({ ...options, recovery: admin }));
  assert.throws(() => privateProxy({ ...options, recovery: admin + ":9443" }));
  assert.throws(() => privateProxy({ ...options, admin: undefined, recovery: undefined }));
  for (const invalid of ["", proof + "=", "a".repeat(31), "a".repeat(129), undefined])
    assert.throws(() => privateProxy({ ...options, proof: invalid }));
  const gate = privateProxy(options).listen(0, "127.0.0.1");
  t.after(() => gate.close());
  await once(gate, "listening");
  function send(host, path, method = "GET", headers = {}, client = edge, proxy = gate) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: "127.0.0.1",
          port: proxy.address().port,
          agent: false,
          servername: "community-gate",
          ca: server.cert,
          ...client,
          method,
          path,
          headers: { host: new URL(host).host, ...headers },
        },
        (res) => {
          res.resume();
          res.on("end", () => resolve(res));
        },
      );
      req.on("error", reject);
      req.end(method === "POST" ? "{}" : undefined);
    });
  }
  for (const client of [{}, other]) await assert.rejects(send(admin, "/", "GET", {}, client));
  for (const [site, path, method, origin] of [
    [admin, "/api/login", "POST", admin],
    [recovery, "/api/admin/login", "POST", recovery],
    [admin, "/api/entries", "POST", recovery],
    [admin, "/api/admin/oidc/frame", "POST", admin],
    [recovery, "/api/admin/oidc/callback", "GET", recovery],
    [admin, "/api/account/login", "POST", admin],
    [admin, "/api/internal/editor-identity", "POST", admin],
    ["https://unrelated.test", "/", "GET", admin],
  ]) {
    assert.equal((await send(site, path, method, { origin })).statusCode, 403);
  }
  assert.equal(seen.length, 0);
  const ok = await send(admin, "/api/admin/login", "POST", {
    origin: admin,
    cookie: "session=test",
    authorization: "discard",
    "x-forwarded-host": "unrelated.test",
    "x-community-ingress": "discard",
  });
  assert.equal(ok.statusCode, 303);
  assert.equal(ok.headers.location, "/");
  assert.equal(ok.headers["set-cookie"].length, 2);
  assert.equal(ok.headers["x-community-ingress"], undefined);
  assert.equal(ok.headers["cache-control"], "private, no-store");
  assert.equal(seen[0].input, "{}");
  assert.equal(seen[0].headers["x-community-ingress"], proof);
  assert.equal(seen[0].headers.cookie, "session=test");
  assert.equal(seen[0].headers.authorization, undefined);
  assert.equal(seen[0].headers["x-forwarded-host"], undefined);
  assert.equal((await send(recovery, "/api/login", "POST", { origin: recovery })).statusCode, 303);
  for (const route of ["session", "login", "complete", "cancel", "logout"]) {
    const path = "/api/admin/oidc/" + route;
    const method = route === "session" ? "GET" : "POST";
    assert.equal((await send(admin, path, method, { origin: admin })).statusCode, 303);
    assert.equal(
      (await send(admin, path, method === "POST" ? "GET" : "POST", { origin: admin })).statusCode,
      403,
    );
    assert.equal((await send(recovery, path, method, { origin: recovery })).statusCode, 403);
    if (method === "POST")
      assert.equal((await send(admin, path, method, { origin: recovery })).statusCode, 403);
  }
  const path = "/api/admin/oidc/callback?state=test&code=sample";
  const frame = { "sec-fetch-dest": "iframe", "sec-fetch-site": "cross-site" };
  assert.equal((await send(admin, path, "GET", frame)).statusCode, 303);
  assert.equal(seen.at(-1).url, path);
  for (const [key, value] of Object.entries(frame)) assert.equal(seen.at(-1).headers[key], value);
  for (const [disabled, active, inactive] of [
    ["admin", recovery, admin],
    ["recovery", admin, recovery],
  ]) {
    const single = privateProxy({ ...options, [disabled]: undefined }).listen(0, "127.0.0.1");
    t.after(() => single.close());
    await once(single, "listening");
    assert.equal((await send(active, "/", "GET", {}, edge, single)).statusCode, 303);
    assert.equal((await send(inactive, "/", "GET", {}, edge, single)).statusCode, 403);
  }
});
