import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { renderDokployCompose } from "../scripts/render-dokploy-compose.mjs";

const checkout = fileURLToPath(new URL("../", import.meta.url));
const sampleEnv = join(checkout, "deploy/dokploy.example.env");
const publisher = join(checkout, "scripts/publish-dokploy-manifest.sh");
const release = {
  image: "registry.example.test/org/community",
  sha: "a".repeat(40),
  digest: "sha256:" + "b".repeat(64),
  proxyDigest: "sha256:" + "c".repeat(64),
};

function dir(t) {
  const path = mkdtempSync(join(tmpdir(), "community-deploy-"));
  t.after(() => rmSync(path, { recursive: true, force: true }));
  return path;
}

test("manifest pins the two published digests and never interpolates deployment secrets", () => {
  const output = renderDokployCompose(release);
  assert.match(output, new RegExp("Source commit: " + release.sha));
  assert.ok(output.includes('image: "' + release.image + "@" + release.digest + '"'));
  assert.ok(output.includes('image: "' + release.image + "@" + release.proxyDigest + '"'));
  assert.ok(!output.includes("@COMMUNITY_IMAGE@"));
  assert.ok(!output.includes("@PRIVATE_PROXY_IMAGE@"));
  assert.ok(!output.includes("example-not-a-production-password"));
  assert.ok(output.includes("${FEEDBACK_CREDITS_TOKEN:-}"));
  assert.ok(output.includes("${ADMIN_PASSWORD:?Set ADMIN_PASSWORD}"));
  assert.equal((output.match(/create_host_path: false/g) ?? []).length, 6);
  for (const input of [
    { ...release, image: "registry.example.test/org/community:latest" },
    { ...release, sha: "main" },
    { ...release, digest: "latest" },
    { ...release, proxyDigest: undefined },
    { ...release, proxyDigest: release.proxyDigest + "\nfoo: bar" },
  ]) assert.throws(() => renderDokployCompose(input), /both published image digests/);
});

test("TCR-only Compose uses paired production tags with the same template", () => {
  const output = renderDokployCompose({ ...release, tcrProduction: true });
  assert.ok(output.includes('image: "' + release.image + ':production"'));
  assert.ok(output.includes('image: "' + release.image + ':proxy-production"'));
  assert.equal(output.split("\n").slice(1).join("\n"), renderDokployCompose(release).split("\n").slice(1).join("\n").replace(release.image + "@" + release.digest, release.image + ":production").replace(release.image + "@" + release.proxyDigest, release.image + ":proxy-production"));
  assert.ok(!output.includes("github.com"));
});

test("Docker Compose renders the existing two-service security and persistence boundary", (t) => {
  const command = process.env.DOKPLOY_TEST_COMPOSE_BIN || "docker";
  const prefix = process.env.DOKPLOY_TEST_COMPOSE_BIN ? [] : ["compose"];
  const env = { PATH: process.env.PATH, HOME: process.env.HOME };
  if (spawnSync(command, [...prefix, "version"], { env }).status !== 0) {
    if (process.env.DOKPLOY_REQUIRE_COMPOSE === "1")
      assert.fail("Docker Compose is required");
    return t.skip("Docker Compose unavailable");
  }
  const work = dir(t);
  const manifest = join(work, "compose.yaml");
  writeFileSync(manifest, renderDokployCompose(release));
  const compose = (envFile = sampleEnv, extra = {}) =>
    spawnSync(command, [
      ...prefix, "--project-name", "community-migration-test",
      "--env-file", envFile, "-f", manifest, "config", "--format", "json",
    ], { encoding: "utf8", env: { ...env, ...extra } });
  const result = compose();
  assert.equal(result.status, 0, result.stderr);
  const config = JSON.parse(result.stdout);
  const { community, "private-gateway": proxy } = config.services;
  assert.deepEqual(Object.keys(config.services).sort(), ["community", "private-gateway"]);
  assert.equal(community.image, release.image + "@" + release.digest);
  assert.equal(proxy.image, release.image + "@" + release.proxyDigest);
  assert.equal(proxy.network_mode, "service:community");
  assert.equal(config.networks.authority.external, true);
  assert.equal(config.networks.authority.name, "example-authority-network");
  assert.equal(config.networks["dokploy-network"].external, true);
  assert.deepEqual(Object.keys(community.networks).sort(), ["authority", "dokploy-network"]);
  for (const service of [community, proxy]) {
    assert.equal(service.pull_policy, "always");
    assert.equal(service.read_only, true);
    assert.deepEqual(service.cap_drop, ["ALL"]);
    assert.equal(service.user, "1000:1000");
    assert.equal(service.logging.driver, "none");
    assert.equal(service.ports, undefined);
    assert.deepEqual(service.tmpfs, ["/tmp:rw,noexec,nosuid,nodev,size=32m,mode=1777"]);
    assert.ok(service.security_opt.includes("no-new-privileges:true"));
  }
  assert.equal(proxy.labels["traefik.enable"], "false");
  assert.equal(community.environment.ADMIN_TRUSTED_PEERS, "127.0.0.1");
  for (const key of ["COMMUNITY_ADMIN_ORIGIN", "COMMUNITY_RECOVERY_ORIGIN"])
    assert.equal(community.environment[key], proxy.environment[key]);
  assert.equal(community.environment.DATABASE_PATH, "/data/community.sqlite");
  assert.equal(community.volumes.find((v) => v.target === "/data").source, "/srv/example-community/data");
  for (const v of [...community.volumes, ...proxy.volumes]) {
    assert.equal(v.type, "bind");
    assert.notEqual(v.bind?.create_host_path, true);
    if (v.target !== "/data") assert.equal(v.read_only, true);
  }
  assert.ok(community.volumes.find((v) => v.target === "/run/secrets/community-runtime.env").source.endsWith("/files/account-runtime.env"));
  assert.deepEqual(proxy.volumes.map((v) => v.target), ["/run/secrets"]);
  assert.ok(community.command.includes("--env-file=/run/secrets/community-runtime.env"));
  assert.equal(community.environment.FEEDBACK_CREDITS_TOKEN, "");
  assert.equal(community.environment.COMMUNITY_FEEDBACK_HOST, "");
  const enabled = compose(sampleEnv, {
    COMMUNITY_FEEDBACK_HOST: "feedback.example.test",
    FEEDBACK_CREDITS_TOKEN: "d".repeat(64),
    ADMIN_OIDC_ENROLL_ONLY: "true",
    ADMIN_OIDC_SUB: "legacy-user",
    ADMIN_OIDC_SUB_FILE: "/run/secrets/old-sub",
  });
  assert.equal(enabled.status, 0, enabled.stderr);
  const configured = JSON.parse(enabled.stdout).services.community.environment;
  assert.equal(configured.COMMUNITY_FEEDBACK_HOST, "feedback.example.test");
  assert.equal(configured.FEEDBACK_CREDITS_TOKEN, "d".repeat(64));
  assert.equal(configured.ADMIN_OIDC_ENROLL_ONLY, "true");
  assert.equal(configured.ADMIN_OIDC_SUB, "legacy-user");
  assert.equal(configured.ADMIN_OIDC_SUB_FILE, "/run/secrets/old-sub");
  for (const name of ["ADMIN_OIDC_ENROLL_ONLY", "ADMIN_OIDC_SUB", "ADMIN_OIDC_SUB_FILE"])
    assert.equal(community.environment[name], null);

  const invalidEnv = join(work, "invalid.env");
  writeFileSync(invalidEnv, readFileSync(sampleEnv, "utf8").replace(/^COMMUNITY_DATA_DIR=.*$/m, ""));
  const invalid = compose(invalidEnv);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /COMMUNITY_DATA_DIR/);
});

test("release branch contains only the generated manifest, is idempotent, and rejects stale main reruns", (t) => {
  const work = dir(t);
  const bare = join(work, "remote.git");
  const local = join(work, "source");
  const manifest = join(work, "compose.yaml");
  const exec = (cmd, args, cwd = work) => {
    const result = spawnSync(cmd, args, {
      cwd, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: work, GIT_CONFIG_NOSYSTEM: "1" },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const git = (...args) => exec("git", args, local);
  exec("git", ["init", "--bare", bare]);
  exec("git", ["init", "--initial-branch=main", local]);
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.test");
  git("remote", "add", "origin", bare);
  writeFileSync(join(local, "source.txt"), "first");
  git("add", "source.txt");
  git("commit", "-m", "first");
  const first = git("rev-parse", "HEAD");
  git("push", "origin", "main");
  const publish = (sha) => exec("bash", [publisher, sha, manifest], local);
  const remoteRef = () => git("ls-remote", "origin", "refs/heads/deploy/dokploy").split("\t")[0];
  writeFileSync(manifest, renderDokployCompose({ ...release, sha: first }));
  const generated = publish(first);
  assert.equal(remoteRef(), generated);
  assert.equal(git("ls-tree", "--name-only", generated), "compose.yaml");
  assert.match(git("show", "-s", "--format=%s", generated), /\[skip ci\]$/);
  assert.equal(publish(first), generated);
  writeFileSync(join(local, "source.txt"), "second");
  git("commit", "-am", "second");
  const second = git("rev-parse", "HEAD");
  git("push", "origin", "main");
  git("checkout", "--detach", first);
  assert.equal(publish(first), "");
  assert.equal(remoteRef(), generated);
  git("checkout", "main");
  writeFileSync(manifest, renderDokployCompose({ ...release, sha: second, digest: "sha256:" + "e".repeat(64) }));
  const next = publish(second);
  assert.notEqual(next, generated);
  assert.equal(remoteRef(), next);
  assert.equal(git("rev-parse", next + "^"), generated);
  assert.match(git("show", next + ":compose.yaml"), new RegExp(second));
});

test("TCR promotion verifies both candidates before mutation and both tags after copy", async (t) => {
  const { createHash } = await import("node:crypto");
  const work = dir(t);
  const base = "registry.example.test/org/community";
  const sha = "a".repeat(40);
  const app = '{"mediaType":"application/vnd.oci.image.manifest.v1+json","role":"community"}';
  const proxy = '{"mediaType":"application/vnd.oci.image.manifest.v1+json","role":"proxy"}';
  const hash = (s) => "sha256:" + createHash("sha256").update(s).digest("hex");
  const digests = [hash(app), hash(proxy)];
  writeFileSync(join(work, "git"), '#!/bin/sh\nprintf "%s\\trefs/heads/main\\n" "$GITHUB_SHA"\n', { mode: 0o755 });
  writeFileSync(join(work, "skopeo"), '#!/usr/bin/env node\n' + `
const { readFileSync, writeFileSync, appendFileSync } = require('node:fs');
const { createHash } = require('node:crypto');
const args = process.argv.slice(2), db = JSON.parse(readFileSync(process.env.MOCK_DB));
appendFileSync(process.env.MOCK_LOG, args.join(' ') + '\\n');
if (args[0] === 'inspect') {
  const value = db[args.at(-1)]; if (!value) process.exit(1); process.stdout.write(value);
} else if (args[0] === 'copy') {
  const [src,dst] = args.slice(-2); if (!db[src] || (process.env.FAIL_PROXY === '1' && dst.endsWith(':proxy-production'))) process.exit(1);
  db[dst]=db[src]; writeFileSync(process.env.MOCK_DB, JSON.stringify(db));
  writeFileSync(args[args.indexOf('--digestfile')+1], 'sha256:'+createHash('sha256').update(db[src]).digest('hex'));
} else process.exit(2);
`, { mode: 0o755 });
  const dbFile = join(work, "db.json"), logFile = join(work, "log");
  const candidates = { [`docker://${base}:sha-${sha}`]: app, [`docker://${base}:proxy-sha-${sha}`]: proxy, [`docker://${base}@${digests[0]}`]: app, [`docker://${base}@${digests[1]}`]: proxy };
  const run = (db, fail = "0") => {
    writeFileSync(dbFile, JSON.stringify(db)); writeFileSync(logFile, "");
    return spawnSync("bash", [join(checkout, "scripts/promote-tcr-compose.sh")], { encoding: "utf8", env: { ...process.env, PATH: `${work}:${process.env.PATH}`, IMAGE: base, GITHUB_SHA: sha, DIGEST: digests[0], PROXY_DIGEST: digests[1], MOCK_DB: dbFile, MOCK_LOG: logFile, FAIL_PROXY: fail } });
  };
  const good = run(candidates);
  assert.equal(good.status, 0, good.stderr);
  const db = JSON.parse(readFileSync(dbFile));
  assert.equal(db[`docker://${base}:production`], app); assert.equal(db[`docker://${base}:proxy-production`], proxy);
  const log = readFileSync(logFile, "utf8").trim().split("\n");
  assert.ok(log[0].includes(`:sha-${sha}`)); assert.ok(log[1].includes(`:proxy-sha-${sha}`));
  assert.ok(log.at(-2).endsWith(":production")); assert.ok(log.at(-1).endsWith(":proxy-production"));
  const bad = run({ ...candidates, [`docker://${base}:proxy-sha-${sha}`]: app });
  assert.notEqual(bad.status, 0); assert.ok(!readFileSync(logFile, "utf8").includes("copy "));
  const partial = run(candidates, "1");
  assert.notEqual(partial.status, 0); assert.match(partial.stderr, /promotion unconfirmed/);
});
