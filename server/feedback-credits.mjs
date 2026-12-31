import { createHash, timingSafeEqual } from "node:crypto";

// The credit endpoint accepts only IDs and a canonical article path. A caller
// cannot supply a name, arbitrary URL, entry category, visibility or other data.
export const FEEDBACK_CREDIT_PATH = "/api/internal/feedback-credits";
const repository = "AnyayayPlus/Chemistry-Note";
const branch = "master";
const site = "https://chemistry-note.seeridia.top";
const waline = "https://comment-chemistry-note.seeridia.top";
const github = "https://api.github.com/repos/" + repository;
const digest = (s) => createHash("sha256").update(s).digest();
const positiveId = (v) => Number.isSafeInteger(v) && v > 0;
const sameId = (a, b) => String(a) === String(b);
const normalized = (s) => s.normalize("NFKC").trim().toLowerCase();
const response = (status, result) => ({ status, body: { ok: status < 300, result } });

function articleFile(path) {
  if (
    typeof path !== "string" ||
    path.length > 2048 ||
    !path.startsWith("/") ||
    !path.endsWith(".html") ||
    /[\\:%?#\p{C}]/u.test(path) ||
    path
      .slice(1)
      .split("/")
      .some((part) => !part || part.startsWith("."))
  )
    return null;
  return path.slice(1, -5) + ".md";
}

function contentFile(path) {
  return (
    typeof path === "string" &&
    path.length <= 2048 &&
    !/[\\:%?#\p{C}]/u.test(path) &&
    path.split("/").every((part) => part && !part.startsWith(".")) &&
    /\.(?:md|svg|png|jpe?g|webp|gif)$/i.test(path)
  );
}

function publicName(comment, botUserId) {
  if (
    comment?.status !== "approved" ||
    (botUserId && sameId(comment.user_id, botUserId)) ||
    typeof comment.nick !== "string" ||
    typeof comment.comment !== "string" ||
    !comment.nick.trim() ||
    comment.nick.length > 80 ||
    /[\p{C}<>@]/u.test(comment.nick)
  )
    return null;
  const name = comment.nick.trim();
  const key = normalized(name);
  if (
    /^(?:匿名(?:用户|者)?|游客|访客|guest|unknown|anonymous|anon)$/iu.test(key) ||
    key === normalized("dot · AI 维护助手") ||
    /^(?:\+?[\d\s().-]{7,})$/.test(key) ||
    /(?:https?:\/\/|www\.)/i.test(key)
  )
    return null;
  // The site's comment placeholder invites users to leave a nickname for the
  // public feedback list. Explicit requests not to be credited always win.
  const text = comment.comment.replace(/<[^>]*>/g, "").replace(/&nbsp;/g, " ");
  if (
    /(?:不要|不用|无需|不必|不想|不愿|别|请勿|拒绝)\s*(?:被\s*)?(?:公开|展示|收录|添加|列入)?\s*(?:署名|昵称|名字|姓名|名录|名单)|(?:do not|don't|no)\s+(?:public\s+)?(?:credit|attribution)/iu.test(
      text,
    )
  )
    return null;
  return name;
}

function flatten(root) {
  const found = [];
  const stack = [root];
  while (stack.length) {
    const row = stack.pop();
    if (!row || typeof row !== "object") continue;
    found.push(row);
    if (Array.isArray(row.children)) stack.push(...row.children);
  }
  return found;
}

export function feedbackCredits(
  db,
  { token, githubToken, botUserId = "65", request = fetch } = {},
) {
  if (token && !/^[A-Za-z0-9_-]{32,128}$/.test(token))
    throw new Error("Invalid feedback credit service token");
  if (token && !/^[1-9][0-9]{0,15}$/.test(String(botUserId)))
    throw new Error("Invalid feedback credit bot user ID");

  // Keep a durable audit/tombstone even if an administrator subsequently
  // hides, edits or removes an entry. A retry cannot restore it.
  db.exec(`
    CREATE TABLE IF NOT EXISTS feedback_credits (
      comment_id INTEGER PRIMARY KEY,
      root_id INTEGER NOT NULL,
      page_path TEXT NOT NULL,
      source_path TEXT NOT NULL,
      pr INTEGER NOT NULL,
      merge_sha TEXT NOT NULL,
      name TEXT NOT NULL,
      waline_user_id TEXT,
      entry_id INTEGER NOT NULL,
      created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
    );
    CREATE INDEX IF NOT EXISTS feedback_credit_user ON feedback_credits(waline_user_id);
  `);

  function authorized(header) {
    return (
      Boolean(token) &&
      typeof header === "string" &&
      timingSafeEqual(digest(header), digest("Bearer " + token))
    );
  }

  function replay(input) {
    const previous = db
      .prepare("SELECT * FROM feedback_credits WHERE comment_id=?")
      .get(input.commentId);
    if (!previous) return null;
    if (
      previous.root_id !== input.rootId ||
      previous.page_path !== input.path ||
      previous.source_path !== input.sourcePath ||
      previous.pr !== input.pr
    )
      return response(409, "conflicting_credit");
    return response(200, "already_recorded");
  }

  async function readJson(url, headers) {
    const res = await request(url, {
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error("Feedback credit verification unavailable");
    return res.json();
  }

  async function verifyComment(input) {
    const query = new URLSearchParams({
      path: input.path,
      ids: String(input.rootId),
    });
    const result = await readJson(waline + "/api/comment?" + query, {
      Origin: site,
      "User-Agent": "Chemistry-Community/feedback-credit",
      Accept: "application/json",
    });
    if (result?.errno !== 0 || !Array.isArray(result?.data?.data))
      throw new Error("Unexpected Waline response");
    const root = result.data.data.find((c) => sameId(c?.objectId, input.rootId));
    if (
      !root ||
      root.url !== input.path ||
      root.status !== "approved" ||
      root.pid != null ||
      root.rid != null
    )
      return null;
    const comment = flatten(root).find((c) => sameId(c.objectId, input.commentId));
    if (
      !comment ||
      comment.url !== input.path ||
      (input.commentId !== input.rootId && !sameId(comment.rid, input.rootId)) ||
      !Number.isSafeInteger(comment.time) ||
      comment.time <= 0
    )
      return null;
    const name = publicName(comment, botUserId);
    if (!name) return null;
    const userId =
      comment.user_id != null && /^[1-9][0-9]{0,15}$/.test(String(comment.user_id))
        ? String(comment.user_id)
        : null;
    return { name, userId, time: comment.time };
  }

  async function verifyPull(input, file, comment) {
    const headers = {
      Accept: "application/vnd.github+json",
      "User-Agent": "Chemistry-Community/feedback-credit",
      ...(githubToken ? { Authorization: "Bearer " + githubToken } : {}),
    };
    const url = github + "/pulls/" + input.pr;
    const pr = await readJson(url, headers);
    const mergedAt = Date.parse(pr?.merged_at);
    if (
      pr?.number !== input.pr ||
      pr.merged !== true ||
      pr.base?.repo?.full_name !== repository ||
      pr.base?.ref !== branch ||
      !Number.isFinite(mergedAt) ||
      mergedAt < comment.time ||
      !/^[0-9a-f]{40}$/.test(pr.merge_commit_sha ?? "") ||
      typeof pr.body !== "string" ||
      !pr.body
        .split(/\r?\n/)
        .some(
          (line) =>
            line.trim() ===
            "Waline-Feedback: " +
              input.commentId +
              (input.explicitSource ? " | " + input.sourcePath : ""),
        )
    )
      return null;

    // A merged PR referencing an unrelated article is not attribution.
    for (let page = 1; page <= 10; page++) {
      const files = await readJson(url + "/files?per_page=100&page=" + page, headers);
      if (!Array.isArray(files)) throw new Error("Unexpected GitHub response");
      if (
        files.some(
          (f) =>
            f?.status !== "removed" &&
            Number.isSafeInteger(f?.changes) &&
            f.changes > 0 &&
            (f.filename === file || f.previous_filename === file),
        )
      )
        return pr.merge_commit_sha;
      if (files.length < 100) return null;
    }
    return null;
  }

  function insert(input, comment, mergeSha) {
    db.exec("BEGIN IMMEDIATE");
    try {
      const previous = replay(input);
      if (previous) {
        db.exec("COMMIT");
        return previous;
      }
      // Existing visible or hidden names win. Never edit, unhide, reorder, or
      // re-add an existing record, even when the same reader changes nickname.
      const existingUser = comment.userId
        ? db
            .prepare(
              "SELECT entry_id FROM feedback_credits WHERE waline_user_id=? ORDER BY comment_id LIMIT 1",
            )
            .get(comment.userId)
        : null;
      const existingName = db
        .prepare("SELECT id,name FROM entries WHERE category='feedbackers' ORDER BY position,id")
        .all()
        .find((r) => normalized(r.name) === normalized(comment.name));
      // Also honor the audit record after a manual delete or rename, including
      // named unregistered visitors for whom there is no stable user ID.
      const previousName = db
        .prepare("SELECT entry_id,name FROM feedback_credits")
        .all()
        .find((r) => normalized(r.name) === normalized(comment.name));
      let entryId = existingUser?.entry_id ?? existingName?.id ?? previousName?.entry_id;
      const created = entryId == null;
      if (created) {
        entryId = db
          .prepare(`INSERT INTO entries(category, position, name, links, visible)
            SELECT 'feedbackers', COALESCE(MAX(position), -1) + 1, ?, '[]', 1
            FROM entries WHERE category='feedbackers'`)
          .run(comment.name).lastInsertRowid;
      }
      db.prepare(`INSERT INTO feedback_credits(comment_id,root_id,page_path,source_path,pr,merge_sha,name,waline_user_id,entry_id)
        VALUES(?,?,?,?,?,?,?,?,?)`).run(
        input.commentId,
        input.rootId,
        input.path,
        input.sourcePath,
        input.pr,
        mergeSha,
        comment.name,
        comment.userId,
        entryId,
      );
      db.exec("COMMIT");
      return response(created ? 201 : 200, created ? "registered" : "already_recorded");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  let active = 0;
  async function record(input) {
    if (!token) return response(403, "disabled");
    if (
      !input ||
      typeof input !== "object" ||
      Array.isArray(input) ||
      Object.keys(input).some(
        (k) => !["commentId", "rootId", "path", "sourcePath", "pr"].includes(k),
      ) ||
      !positiveId(input.commentId) ||
      !positiveId(input.rootId) ||
      !positiveId(input.pr) ||
      !articleFile(input.path) ||
      (input.sourcePath !== undefined && !contentFile(input.sourcePath))
    )
      return response(422, "invalid_request");
    // A general feedback page may refer to another chapter or a figure.
    // Explicit source paths must be matched by an exact PR body marker.
    input = {
      ...input,
      explicitSource: input.sourcePath !== undefined,
      sourcePath: input.sourcePath ?? articleFile(input.path),
    };
    const previous = replay(input);
    if (previous) return previous;
    if (active >= 4) return response(429, "busy");
    active++;
    try {
      const comment = await verifyComment(input);
      if (!comment) return response(422, "ineligible_comment");
      const mergeSha = await verifyPull(input, input.sourcePath, comment);
      if (!mergeSha) return response(409, "unverified_fix");
      return insert(input, comment, mergeSha);
    } catch {
      // Report only a generic retryable error; never expose upstream data,
      // credentials, the private database, or the reader's metadata.
      return response(503, "verification_unavailable");
    } finally {
      active--;
    }
  }
  return { authorized, record };
}
