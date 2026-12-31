import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const template = new URL("../deploy/dokploy.compose.template.yaml", import.meta.url);

export function renderDokployCompose({ image, sha, digest, proxyDigest }) {
  if (
    !/^[a-z0-9.-]+\/[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/.test(image ?? "") ||
    !/^[0-9a-f]{40}$/.test(sha ?? "") ||
    ![digest, proxyDigest].every((d) => /^sha256:[0-9a-f]{64}$/.test(d ?? ""))
  ) {
    throw new Error("Expected registry/repository, source SHA and both published image digests");
  }
  const text = readFileSync(template, "utf8");
  for (const marker of ["@COMMUNITY_IMAGE@", "@PRIVATE_PROXY_IMAGE@"]) {
    if (text.split(marker).length !== 2) throw new Error("Invalid Compose template");
  }
  return (
    "# Generated deployment manifest. Source commit: " + sha + "\n" +
    text
      .replace("@COMMUNITY_IMAGE@", image + "@" + digest)
      .replace("@PRIVATE_PROXY_IMAGE@", image + "@" + proxyDigest)
  );
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [image, sha, digest, proxyDigest] = process.argv.slice(2);
  process.stdout.write(renderDokployCompose({ image, sha, digest, proxyDigest }));
}
