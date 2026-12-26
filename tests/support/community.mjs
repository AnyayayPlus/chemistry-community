import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { PendingReview } from "../../server/accounts.mjs";
import { reviewIdentity } from "../../server/account-store.mjs";

export const reviewRefs = { operator: "reviewer-1", batch: "isolated", evidence: "case-1" };
// Test the same HTTP contract as the React client, including the browser-bound pickup.
function sdkPost(service, action, attempt, headers) {
  const { origin } = service.providers.admin;
  return service.adminSdk.handle(
    new Request(origin + service.adminSdk.basePath + "/" + action, {
      method: "POST",
      headers: { ...headers, origin, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ attempt }),
    }),
  );
}

export async function startLogin(service, purpose, article) {
  if (purpose !== "admin" || !service.adminSdk) return service.start(purpose, article);
  const attempt = randomBytes(16).toString("hex");
  const response = await sdkPost(service, "login", attempt);
  assert.equal(response.status, 303);
  return {
    location: response.headers.get("location"),
    cookies: response.headers.getSetCookie(),
    attempt,
  };
}

export async function finishLogin(service, purpose, { query, headers, attempt }) {
  if (purpose !== "admin" || !service.adminSdk) return service.finish(purpose, query, headers);
  const callback = new URL(service.providers.admin.callback);
  callback.search = query.toString();
  const ready = await service.adminSdk.handle(new Request(callback, { headers }));
  if (ready.status !== 200) throw new Error("Expired login");
  const completed = await sdkPost(service, "complete", attempt, headers);
  const body = await completed.json();
  if (body.status === "review") throw new PendingReview(body.reference);
  if (completed.status === 403) throw new Error("Admission denied");
  assert.equal(completed.status, 200);
  assert.equal(body.status, "authenticated");
  const cookies = completed.headers.getSetCookie().filter((c) => /^(?:__Host-)?cc_admin=/.test(c));
  assert.equal(cookies.length, 1);
  return { cookies };
}

export async function begin(service, purpose = "reader", article = "/lesson.html?view=1#part") {
  const start = await startLogin(service, purpose, article);
  const response = await fetch(start.location, { redirect: "manual" });
  assert.equal(response.status, 303);
  const query = new URL(response.headers.get("location")).searchParams;
  const headers = { cookie: start.cookies[0].split(";")[0] };
  return { query, headers, attempt: start.attempt };
}
export async function login(service, purpose = "reader", article) {
  const result = await finishLogin(service, purpose, await begin(service, purpose, article));
  return { result, headers: { cookie: result.cookies.at(-1).split(";")[0] } };
}
export async function pending(service, purpose = "reader") {
  try {
    await login(service, purpose);
  } catch (error) {
    if (error instanceof PendingReview) return error.reference;
    throw error;
  }
  throw new Error("Unreviewed subject was accepted");
}
export function approve(db, reviewId, purpose = "reader", owner) {
  return reviewIdentity(db, {
    ...reviewRefs,
    action: owner ? "link" : "new-reader",
    purpose,
    reviewId,
    ...owner,
  });
}
export async function registerReader(db, service) {
  const reviewId = await pending(service);
  assert.equal(approve(db, reviewId), "new");
  return login(service);
}
export function ownerOf(db, accountId) {
  const row = db
    .prepare(`SELECT a.public_id,l.id FROM community_accounts a
    JOIN community_identity_links l ON a.id=l.account_id WHERE a.id=? AND l.purpose='reader'`)
    .get(accountId);
  return { accountId, publicId: row.public_id, original: { linkId: row.id } };
}
