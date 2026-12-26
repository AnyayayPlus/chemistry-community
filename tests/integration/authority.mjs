import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { eq } from "drizzle-orm";
import { createAuthority } from "./src/server/authority.ts";
import { catalog } from "./src/server/admin/catalog.ts";
import { migrateDatabase } from "./src/server/db/migrate.ts";
import { clientPolicy } from "./src/server/db/schema.ts";
import { oauthClient } from "./src/server/db/auth-schema.ts";
import { registerClient, registerUser } from "./tests/support/fixtures.ts";
import { testDatabase } from "./tests/support/postgres.ts";
import { agent } from "./tests/support/protocol.ts";
import { gatewayLab } from "./authority-gateway.mjs";

const { accounts, PendingReview } = await import(
  process.env.COMMUNITY_ROOT + "/server/accounts.mjs"
);
const { consumeNotices } = await import(process.env.COMMUNITY_ROOT + "/server/access-notices.mjs");
const { AccessUnavailable, serviceAccess, configureProviders } = await import(
  process.env.COMMUNITY_ROOT + "/server/authority-access.mjs"
);
const { approve, startLogin, finishLogin } = await import(
  process.env.COMMUNITY_ROOT + "/tests/support/community.mjs"
);
const random = () => randomBytes(32).toString("hex");
const requireResult = (value) => {
  if (!value) throw new Error("Unexpected result");
};
const reader = "https://reader.test",
  admin = "https://admin.test";
const apps = catalog(
  JSON.stringify({
    "chemistry-reader": [reader + "/api/account/oidc/callback"],
    "chemistry-admin": [admin + "/api/admin/oidc/callback"],
  }),
);
const db = new DatabaseSync(":memory:");
let postgres, gateway;
let stage = "isolated postgres";
try {
  postgres = await testDatabase();
  stage = "migrate";
  await migrateDatabase(postgres.pool);
  stage = "P5 gateway";
  gateway = await gatewayLab((request) => center.handle(request));
  const { origin, serviceOrigin, serviceIngressKey } = gateway;
  const center = createAuthority(postgres.pool, {
    origin,
    serviceOrigin,
    serviceIngressKey,
    secret: random(),
    catalog: apps,
    privateIngressKey: gateway.privateIngressKey,
  });
  stage = "register";
  const registrar = await registerUser(center, "registrar");
  const group = "chemistry-community-administrators";
  const person = await registerUser(center, "chemist", { group, totp: true });
  const env = {
    NODE_ENV: "production",
    SEER_SERVICE_ORIGIN: serviceOrigin,
    COMMUNITY_ADMIN_ORIGIN: admin,
    COMMUNITY_SITE_ORIGIN: reader,
  };
  for (const purpose of ["reader", "admin"]) {
    const app = "chemistry-" + purpose;
    const policy = apps[app];
    const client = await registerClient(
      center,
      registrar,
      purpose,
      purpose === "reader" ? reader : admin,
    );
    // Only customize the isolated fixture rows. Enforce the real catalog scopes,
    // exact callbacks, private policy and group in the actual authorization code path.
    await center.db
      .update(oauthClient)
      .set({ redirectUris: policy.callbacks })
      .where(eq(oauthClient.clientId, client.id));
    await center.db
      .update(clientPolicy)
      .set({ application: app, requiresPrivate: policy.private, requiredGroup: policy.group })
      .where(eq(clientPolicy.clientId, client.id));
    const prefix = purpose === "admin" ? "ADMIN_OIDC_" : "COMMUNITY_OIDC_";
    env[prefix + "ISSUER"] = origin + "/api/auth";
    env[prefix + "CLIENT_ID"] = client.id;
    env[prefix + "CLIENT_SECRET"] = client.secret;
    env[prefix + "ACCESS_URL"] = serviceOrigin + "/internal/v1/access";
    env[prefix + "ACCESS_SECRET"] = client.service;
    env[prefix + "ACCESS_CERT_FILE"] = gateway[purpose].cert;
    env[prefix + "ACCESS_KEY_FILE"] = gateway[purpose].key;
    env[prefix + "ACCESS_CA_FILE"] = gateway[purpose].ca;
  }
  stage = "mTLS configuration";
  assert.throws(() =>
    configureProviders({ ...env, ADMIN_OIDC_ACCESS_KEY_FILE: gateway.reader.key }),
  );
  assert.throws(() =>
    configureProviders({
      ...env,
      ADMIN_OIDC_ACCESS_KEY_FILE: gateway.reader.key,
      ADMIN_OIDC_ACCESS_CERT_FILE: gateway.reader.cert,
    }),
  );
  for (const url of [
    env.COMMUNITY_OIDC_ACCESS_URL + "/",
    env.COMMUNITY_OIDC_ACCESS_URL + "?",
    env.COMMUNITY_OIDC_ACCESS_URL + "#",
    serviceOrigin + "/other/../internal/v1/access",
    origin + "/internal/v1/access",
    serviceOrigin + "/api/auth/oauth2/token",
  ]) {
    assert.throws(() => serviceAccess({ ...env, COMMUNITY_OIDC_ACCESS_URL: url }, "reader"));
  }
  // The gateway must reject a caller without a client certificate during TLS.
  await assert.rejects(
    fetch(serviceOrigin + "/internal/v1/access/notices", {
      method: "POST",
      signal: AbortSignal.timeout(4000),
    }),
    { name: "TypeError" },
  );
  for (const purpose of ["reader", "admin"]) {
    const prefix = purpose === "reader" ? "COMMUNITY_OIDC_ACCESS_" : "ADMIN_OIDC_ACCESS_";
    for (const name of ["CERT_FILE", "KEY_FILE", "CA_FILE"]) {
      const missing = { ...env, [prefix + name]: "" };
      assert.throws(() => configureProviders(missing));
      assert.throws(() => serviceAccess(missing, purpose));
    }
    stage = "mTLS trust rejection";
    for (const override of [
      { [prefix + "CERT_FILE"]: gateway.wrong.cert, [prefix + "KEY_FILE"]: gateway.wrong.key },
      { [prefix + "CA_FILE"]: gateway.wrongCA },
    ]) {
      const service = serviceAccess({ ...env, ...override }, purpose);
      await assert.rejects(service.claim(), AccessUnavailable);
    }
  }
  stage = "host validation and redirect isolation";
  let publicRequests = 0,
    redirects = 0,
    leaked = false;
  const publicPort = await gateway.probe("public", (req, res) => {
    publicRequests++;
    if (req.socket.getPeerCertificate()?.fingerprint256 || req.headers.authorization) leaked = true;
    res.writeHead(503).end();
  });
  const probeIssuer = "https://" + new URL(origin).hostname + ":" + publicPort + "/api/auth";
  const discovery = configureProviders({ ...env, COMMUNITY_OIDC_ISSUER: probeIssuer }).reader;
  await assert.rejects(discovery.config(), AccessUnavailable);
  requireResult(publicRequests === 1 && !leaked);
  const redirectPort = await gateway.probe("service", (req, res) => {
    redirects++;
    if (!req.socket.authorized || req.url !== "/internal/v1/access/notices") leaked = true;
    res.writeHead(307, { location: probeIssuer + "/oauth2/token" }).end();
  });
  // One endpoint presents a certificate for a different hostname. The other
  // is valid but redirects to the public issuer. Neither can obtain a second POST.
  for (const port of [publicPort, redirectPort]) {
    const endpoint = "https://" + new URL(serviceOrigin).hostname + ":" + port;
    const access = serviceAccess(
      {
        ...env,
        SEER_SERVICE_ORIGIN: endpoint,
        ADMIN_OIDC_ACCESS_URL: "",
        COMMUNITY_OIDC_ACCESS_URL: endpoint + "/internal/v1/access",
      },
      "reader",
    );
    await assert.rejects(access.claim(), AccessUnavailable);
  }
  requireResult(publicRequests === 1 && redirects === 1 && !leaked);

  // Independent browser sessions ensure a reader never needs private ingress.
  const publicRequest = (req) =>
    fetch(req, { redirect: "manual", signal: AbortSignal.timeout(8000) });
  const browsers = { reader: agent(origin, publicRequest), admin: agent(origin, gateway.browser) };
  const application = accounts(db, env);
  let lastStep = 0;
  async function run(purpose, enroll) {
    const browser = browsers[purpose];
    stage = purpose + " start";
    const start = await startLogin(application, purpose, "/lesson.html?edit=1#section");
    if (purpose === "admin") {
      requireResult(!start.location.includes(start.attempt));
      const outside = await publicRequest(start.location);
      requireResult(outside.status === 400 || outside.status === 403);
      await outside.body?.cancel();
    }
    stage = purpose + " authorize";
    let step = await browser.visit(new URL(start.location));
    if (step.pathname === "/sign-in")
      step = await browser.submit(step, {
        action: "login",
        email: person.email,
        password: person.password,
      });
    if (step.pathname === "/challenge") {
      stage = purpose + " TOTP";
      // A second management authorization needs a fresh, real time step.
      if (lastStep === Math.floor(Date.now() / 30000)) await delay(30100 - (Date.now() % 30000));
      lastStep = Math.floor(Date.now() / 30000);
      step = await browser.submit(step, { action: "totp", code: person.totp.generate() });
    } else requireResult(purpose === "reader");
    if (step.pathname === "/consent")
      step = await browser.submit(step, { action: "consent", accept: true });
    requireResult(step.origin + step.pathname === apps["chemistry-" + purpose].callbacks[0]);
    stage = purpose + " callback";
    const headers = { cookie: start.cookies[0].split(";")[0] };
    try {
      const result = await finishLogin(application, purpose, {
        query: step.searchParams,
        headers,
        attempt: start.attempt,
      });
      requireResult(!enroll);
      return { cookie: result.cookies.at(-1).split(";")[0] };
    } catch (error) {
      if (!enroll || !(error instanceof PendingReview)) throw error;
      return error.reference;
    }
  }
  const first = await run("admin", false);
  const firstManager = await application.current(first, "admin");
  requireResult(firstManager?.id);
  await application.logout(first, "admin");
  requireResult(!(await application.current(first, "admin")));
  const adminSession = await run("admin", false);
  requireResult(db.prepare("SELECT COUNT(*) AS n FROM community_identity_reviews").get().n === 0);
  requireResult(db.prepare("SELECT COUNT(*) AS n FROM community_accounts").get().n === 0);
  const readerRef = await run("reader", true);
  requireResult(approve(db, readerRef) === "new");
  const readerSession = await run("reader", false);
  const user = await application.current(readerSession);
  stage = "access";
  const manager = await application.current(adminSession, "admin");
  requireResult(user?.id && manager?.id === firstManager.id && manager.id !== user.id);
  requireResult(!(await application.current(readerSession, "admin")));
  await center.setMembership(person.id, group, false);
  requireResult(!(await application.current(adminSession, "admin")));
  stage = "revocation delivery";
  const delivered = await consumeNotices(db, "admin", application.providers.admin.access);
  requireResult(delivered.acknowledged === 1 && delivered.removed === 0);
  const again = await consumeNotices(db, "admin", application.providers.admin.access);
  requireResult(!again.acknowledged);
  const notices = await postgres.pool.query("SELECT state FROM revocation_outbox");
  requireResult(notices.rows.length === 1 && notices.rows[0].state === "sent");
  requireResult((await application.current(readerSession))?.id === user.id);
  await application.logout(readerSession, "reader");
  requireResult(!(await application.current(readerSession)));
  stage = "P5 route and certificate separation";
  requireResult(gateway.observed());
  for (const provider of Object.values(application.providers))
    requireResult(provider.access.releaseStats().unconfirmed === 0);
  console.log(
    "PASS chemistry reader + private admin, P5 public TLS, private and service mTLS, missing and wrong certificate rejection, exact callbacks, TOTP, admission, group removal, notices, logout",
  );
} catch (error) {
  console.error("FAIL chemistry authority integration at", stage, error.constructor.name);
  process.exitCode = 1;
} finally {
  db.close();
  await gateway?.close();
  await postgres?.close();
}
