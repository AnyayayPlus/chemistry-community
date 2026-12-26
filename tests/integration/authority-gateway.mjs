// Loaded only inside authority.sh's disposable copy. Nothing is installed in
// the system trust store and no test hostname is resolved externally.
import dns from "node:dns";
import { once } from "node:events";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as tlsServer, request as tlsRequest } from "node:https";
import { join } from "node:path";
import { setDefaultCACertificates } from "node:tls";
import { X509Certificate } from "node:crypto";
import { createGateway } from "./ops/gateway.mjs";
import { execute, materials, origin, service } from "./ops/lab/sandbox.mjs";

export async function gatewayLab(handle) {
  const root = process.cwd();
  if (root !== process.env.HOME || !process.env.COMMUNITY_ROOT)
    throw new Error("Isolated lab only");
  const dir = join(root, "materials");
  mkdirSync(dir, { mode: 0o700 });
  const material = materials(dir, "community-lab");
  const pub = new URL(origin);
  const internal = new URL(service);
  const serviceIngressKey = material.edge.SEER_SERVICE_INGRESS_KEY;
  const privateIngressKey = material.edge.SEER_PRIVATE_INGRESS_KEY;
  // The P5 lab supplies one service leaf. Issue a second one from that same
  // disposable service CA to exercise reader/admin key separation.
  const ssl = (...args) => execute("openssl", args, { cwd: dir, stage: "community lab TLS" });
  ssl(
    "req",
    "-new",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:P-256",
    "-nodes",
    "-subj",
    "/CN=admin.test",
    "-keyout",
    "admin.test.key",
    "-out",
    "admin.csr",
  );
  writeFileSync(
    join(dir, "admin.ext"),
    "basicConstraints=critical,CA:FALSE\nextendedKeyUsage=clientAuth\n",
  );
  ssl(
    "x509",
    "-req",
    "-in",
    "admin.csr",
    "-CA",
    "service.ca",
    "-CAkey",
    "service.ca.key",
    "-CAcreateserial",
    "-days",
    "1",
    "-out",
    "admin.test.crt",
    "-extfile",
    "admin.ext",
  );
  const files = (name) => ({
    cert: join(dir, name + ".crt"),
    key: join(dir, name + ".key"),
    ca: join(dir, "server.ca"),
  });
  const reader = files("service.test"),
    admin = files("admin.test");
  const fingerprint = (pair) => new X509Certificate(readFileSync(pair.cert)).fingerprint256;
  const clients = new Map([
    [fingerprint(reader), "reader"],
    [fingerprint(admin), "admin"],
  ]);
  const dnsNames = [pub.hostname, internal.hostname, "127.0.0.1"];
  dns.lookup = (host, options, callback) => {
    if (!dnsNames.includes(host)) throw new Error("Unexpected lab hostname");
    if (typeof options === "function") queueMicrotask(() => options(null, "127.0.0.1", 4));
    else if (options.all)
      queueMicrotask(() => callback(null, [{ address: "127.0.0.1", family: 4 }]));
    else queueMicrotask(() => callback(null, "127.0.0.1", 4));
  };
  // The public OIDC client needs only the lab's server CA, never a client identity.
  setDefaultCACertificates([material.serverCA]);
  const upstream = createServer(async (req, res) => {
    try {
      const body = [];
      for await (const chunk of req) body.push(chunk);
      const request = new Request("https://" + req.headers.host + req.url, {
        method: req.method,
        headers: req.headers,
        body: body.length ? Buffer.concat(body) : undefined,
      });
      const response = await handle(request);
      const headers = Object.fromEntries(response.headers);
      if (headers["set-cookie"]) headers["set-cookie"] = response.headers.getSetCookie();
      res.writeHead(response.status, headers);
      res.end(Buffer.from(await response.arrayBuffer()));
    } catch {
      res.writeHead(503).end();
    }
  });
  const servers = [upstream];
  async function close() {
    await Promise.all(
      servers.map(
        (server) =>
          new Promise((resolve) => {
            server.close(resolve);
            server.closeAllConnections();
          }),
      ),
    );
  }
  try {
    upstream.listen(0, "127.0.0.1");
    await once(upstream, "listening");
    const read = (filename) => material.edge[filename].trimEnd();
    const routes = new Set();
    let invalid = false;
    for (const [edge, url] of [
      ["public", pub],
      ["service", internal],
    ]) {
      const server = createGateway(
        edge,
        url,
        edge === "service" ? serviceIngressKey : undefined,
        read,
        upstream.address().port,
      );
      servers.push(server);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      url.port = String(server.address().port);
      server.prependListener("request", (req) => {
        if (req.socket.servername !== url.hostname || req.headers.host !== url.host) invalid = true;
        const peer = req.socket.getPeerCertificate()?.fingerprint256;
        if (edge === "service") {
          const purpose = clients.get(peer);
          if (
            !purpose ||
            !req.socket.authorized ||
            req.headers.origin ||
            req.headers.cookie ||
            !req.headers.authorization?.startsWith("Bearer ") ||
            req.method !== "POST" ||
            !/^\/internal\/v1\/access\/(check|release|notices|exchange)$/.test(req.url)
          )
            invalid = true;
          routes.add(purpose + "/" + req.url.split("/").at(-1));
        } else {
          if (peer || req.url.startsWith("/internal/")) invalid = true;
          routes.add("public" + req.url.split("?")[0]);
        }
      });
    }
    // Simulate only the private browser's TCP route. The actual gateway
    // verifies a separate client identity and supplies the private proof.
    const privateEdge = createGateway(
      "private",
      pub,
      privateIngressKey,
      read,
      upstream.address().port,
    );
    servers.push(privateEdge);
    privateEdge.listen(0, "127.0.0.1");
    await once(privateEdge, "listening");
    async function browser(request) {
      const url = new URL(request.url);
      if (url.origin !== pub.origin) throw new Error("Unexpected browser origin");
      const body = request.body ? Buffer.from(await request.arrayBuffer()) : undefined;
      const response = await new Promise((resolve, reject) => {
        const req = tlsRequest(
          {
            hostname: "127.0.0.1",
            port: privateEdge.address().port,
            servername: pub.hostname,
            ca: material.serverCA,
            ...material.clients.private,
            agent: false,
            method: request.method,
            path: url.pathname + url.search,
            headers: { ...Object.fromEntries(request.headers), host: pub.host },
            signal: AbortSignal.timeout(8000),
          },
          resolve,
        );
        req.on("error", reject);
        req.end(body);
      });
      const headers = new Headers();
      for (let i = 0; i < response.rawHeaders.length; i += 2)
        headers.append(response.rawHeaders[i], response.rawHeaders[i + 1]);
      const chunks = [];
      for await (const chunk of response) chunks.push(chunk);
      return new Response(Buffer.concat(chunks), { status: response.statusCode, headers });
    }

    // A TLS peer which *asks* for a client certificate makes unintended
    // inheritance by discovery observable even on an otherwise public route.
    async function probe(name, handle) {
      const server = tlsServer(
        {
          cert: material.edge[name + ".crt"],
          key: material.edge[name + ".key"],
          ca: material.edge["service.ca"],
          requestCert: true,
          rejectUnauthorized: false,
        },
        handle,
      );
      servers.push(server);
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      return server.address().port;
    }
    return {
      origin: pub.origin,
      serviceOrigin: internal.origin,
      serviceIngressKey,
      privateIngressKey,
      browser,
      reader,
      admin,
      wrong: files("private.test"),
      wrongCA: join(dir, "private.ca"),
      probe,
      observed: () =>
        !invalid &&
        [
          "reader/exchange",
          "reader/check",
          "reader/release",
          "admin/exchange",
          "admin/check",
          "admin/release",
          "admin/notices",
          "public/api/auth/.well-known/openid-configuration",
          "public/api/auth/jwks",
          "public/api/auth/oauth2/token",
          "public/api/auth/oauth2/userinfo",
        ].every((route) => routes.has(route)),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
