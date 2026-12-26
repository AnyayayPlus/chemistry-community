const escape = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (c) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[c],
  );

export function page(res, status, title, content, forms = false) {
  res.writeHead(status, {
    "Content-Type": "text/html; charset=utf-8",
    "Cache-Control": "private, no-store",
    "Content-Security-Policy":
      "default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    "Referrer-Policy": forms ? "same-origin" : "no-referrer",
    "X-Content-Type-Options": "nosniff",
  });
  res.end(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escape(title)} · 化学笔记</title><style>
    :root{color-scheme:light dark;font:17px/1.7 system-ui,sans-serif}body{max-width:44rem;margin:0 auto;padding:clamp(1.25rem,5vw,4rem)}
    a{color:LinkText;text-underline-offset:.2em}h1{font-size:2rem;overflow-wrap:anywhere}h2{font-size:1.2rem;margin-top:2rem}
    ul{padding:0;list-style:none}li{border-top:1px solid GrayText;padding:.7rem 0;overflow-wrap:anywhere}
    small{color:GrayText}input,button{font:inherit;padding:.25rem .6rem}form{margin:1rem 0}
    </style><main><a href="/">化学笔记</a><h1>${escape(title)}</h1>${content}</main></html>`);
}

const articleUrl = (path) =>
  "/" + path.replace(/\.md$/, ".html").split("/").map(encodeURIComponent).join("/");
const titleOf = (path) => path.split("/").at(-1).replace(/\.md$/, "");
const labels = {
  pending: "正在创建",
  open: "待审核",
  closed: "已关闭",
  merged: "已合并",
  excluded: "已合并，本文未被修改",
};

export function publicProfile(res, account, entries) {
  const articles = [...new Set(entries.map((e) => e.merged_path))];
  const items = articles
    .map((path) => `<li><a href="${articleUrl(path)}">${escape(titleOf(path))}</a></li>`)
    .join("");
  return page(
    res,
    200,
    account.display_name,
    `<p>已合并 ${entries.length} 次投稿 · ${articles.length} 篇文章</p>${items ? "<h2>参与编辑的文章</h2><ul>" + items + "</ul>" : ""}`,
  );
}

export function privateHistory(res, account, entries) {
  const items = entries
    .map(
      (e) =>
        `<li>${escape(titleOf(e.merged_path || e.source_path))} <small>${labels[e.state] || "待审核"}${e.pr ? " · PR #" + Number(e.pr) : ""}</small></li>`,
    )
    .join("");
  return page(
    res,
    200,
    "我的投稿",
    `<a href="/u/${account.public_id}">我的主页</a>
    ${items ? "<ul>" + items + "</ul>" : "<p>暂无投稿记录。</p>"}
    <form method="post" action="/api/account/profile"><label>公开署名 <input required maxlength="80" name="name" value="${escape(account.display_name || "")}"></label>
    <button>保存署名</button></form><form method="post" action="/api/account/logout"><button>退出本站</button></form>`,
    true,
  );
}
