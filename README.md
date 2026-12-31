# Chemistry Note Community

化学笔记的社区服务。读者通过 SEER Authority 投稿，查看审核进度和公开主页。管理员在私网后台管理共建者、反馈者和赞助记录。React、shadcn/ui 和 Vite+ 提供管理界面，Node.js 与 SQLite 保存账号和贡献记录。

## 本地运行

需要 Node.js 24 或更高版本和 pnpm。首次安装依赖后，设置至少 12 个字符的管理员密码：

```sh
pnpm install
ADMIN_PASSWORD='替换为本地管理员密码' node server/index.mjs
pnpm dev
```

访问 Vite 输出的本地地址。Vite 将 `/api` 代理到本地 3000 端口。数据库默认为 `data/community.sqlite`；不要将密码或数据库提交到仓库。

## 导入现有名单

停掉服务，使用原项目的 `data` 目录及一个**不存在或空的**数据库路径：

```sh
node server/import.mjs /path/to/Chemistry-Note/data ./data/community.sqlite
```

如果目标目录不存在，先创建目录。导入会保留记录顺序、同名记录及邮箱，将赞助金额转换为整数分；非空数据库会拒绝再次导入。请先备份原始数据并核对输出的数量和金额。

## 构建和测试

```sh
pnpm run build
node --test tests/*.test.mjs
pnpm exec playwright install chromium --only-shell
pnpm run test:admin
```

构建后启动服务，直接访问 3000 端口。`GET /api/public` 提供 `{members, feedbackers, appreciators}`，仅包含已公开数据，不含邮箱；`/api/entries` 需管理员登录。笔记站读取公开名单和按文章查询的编辑贡献。

## 容器与后续部署

### 接收站内编辑署名

为社区服务和编辑器 API 配置同一个随机 `EDITOR_CONTRIBUTIONS_TOKEN`。编辑器的 `EDITOR_CONTRIBUTIONS_URL` 指向本服务的 `/api/internal/editor-contributions`，使用服务间内网或 HTTPS。默认内容仓库为 `AnyayayPlus/Chemistry-Note`，目标分支为 `master`，可用 `EDITOR_REPOSITORY` 和 `EDITOR_BRANCH` 覆盖。原有社区名单继续使用原数据表。

SQLite 按仓库、目标分支和投稿分支保存待审署名。后台每分钟选取到期记录，向 GitHub 核对 PR 的来源、目标分支、合并状态和文件差异。打开的 PR 通常在约三至四分钟内复查，遇到限流会顺延。公开仓库可直接查询；较大流量或私有仓库可配置对目标仓库有 Pull requests 读取权限的 `EDITOR_GITHUB_READ_TOKEN`。[GitHub Pull Requests API](https://docs.github.com/en/rest/pulls/pulls)

首页读取 `GET /api/public/editor-contributors`，文章传 `?path=<仓库相对 Markdown 路径>`。响应的 `contributors` 数组只含公开记录的数字 ID、署名和已合并投稿次数。账号投稿按稳定的账号 ID 归集，历史自填署名仍按原私有记录归集。以往没有投稿署名的 PR 沿用已有 Git 贡献记录。

`Dockerfile` 和 `compose.yaml` 可供本地试运行及后续 Dokploy 适配。数据必须持久化挂载到 `/data`，独立备份 SQLite 数据库并演练恢复。部署前检查资源和路由，在网关隔离公开 API 和管理 API。管理端通过私网 HTTPS 使用 SEER 登录。用 `COMMUNITY_RECOVERY_ORIGIN` 为密码救援保留独立的私网入口。本项目不会自动创建云资源。

### SEER Authority 和社区账号

读者在笔记站确认投稿时开始授权码登录。社区服务用 `openid-client` 校验 PKCE S256、state、nonce、签名、issuer 和 audience，按 `(iss, sub)` 找到站内账号。IdP 应使用稳定的 subject，并提供与当前邮箱匹配的 `email_verified` 声明。现有自填署名按原记录展示。公开昵称由读者确认。

| 配置 | 读者 | 私网管理员 |
| --- | --- | --- |
| 浏览器入口 | `COMMUNITY_SITE_ORIGIN` | `COMMUNITY_ADMIN_ORIGIN` |
| 应用级 issuer | `COMMUNITY_OIDC_ISSUER` | `ADMIN_OIDC_ISSUER` |
| 客户端 ID | `COMMUNITY_OIDC_CLIENT_ID` | `ADMIN_OIDC_CLIENT_ID` |
| 客户端密钥文件 | `COMMUNITY_OIDC_CLIENT_SECRET_FILE` | `ADMIN_OIDC_CLIENT_SECRET_FILE` |
| 精确回调路径 | `/api/account/oidc/callback` | `/api/admin/oidc/callback` |

私网管理端使用 [SEER SDK](https://github.com/Seeridia/seer-sdk) 的 React 与 Node.js 包。打开页面后直接在 SDK 表单内完成密码、动态码和授权确认。凭据只提交给 SEER 私网表单。

SEER 按 `chemistry-admin` 的准入策略核验私网来源、管理组成员资格和本次 TOTP。首次获准即可登录，社区不创建本地账号或身份关联，每次受保护的管理请求都要通过在线复核。读者仍需核验并绑定社区账号。两端分别配置客户端、服务凭据、证书和回调，会话互不通用。

**升级 SEER 管理登录前**，先从部署配置和容器环境中移除 `ADMIN_OIDC_ENROLL_ONLY`、`ADMIN_OIDC_SUB` 和 `ADMIN_OIDC_SUB_FILE`。旧限制仍生效时，新版会拒绝启动。回退旧版时须同时恢复原配置。详见[身份接入、迁移与恢复](docs/authority.md)。

笔记站网关按路径将读者登录、回调、会话、署名、本人投稿、退出和 `/u/<公开ID>` 转给社区服务。公开署名使用 `GET /api/public/editor-contributors`；私网管理接口由内网入口提供。登录、回调、读者资料和本人投稿绕过边缘缓存。编辑器使用 `EDITOR_ACCOUNT_URL` 向私有 `POST /api/internal/editor-identity` 核实会话，使用 `EDITOR_CONTRIBUTIONS_URL` 登记稿件，两者使用同一个服务凭据。编辑器将 `EDITOR_ACCOUNT_COOKIE` 设为 `__Host-cc_reader`（HTTP 本地开发为 `cc_reader`），只转发笔记站的读者会话。

部署前用 SQLite 一致性备份保留当前数据，并核对既有卷实际挂载到 `/data`。新版本追加账号表及投稿状态字段，旧格式记录可以继续读取。Compose 的默认项目名沿用旧目录名以复用已有本地卷，已有自定义项目名的实例继续使用其项目名。发布后核对匿名获取名单、当页署名，读者只能在投稿时登录，私网管理角色可编辑原有名单。

## 镜像交付

推送 `main` 后，GitHub Actions 先检查构建、权限测试和浏览器登录流程。`MIGRATION_FREEZE=true` 会跳过发布。应用使用 `sha-<commit>` 标签，私网代理使用 `proxy-sha-<commit>` 标签。应用同时更新 `latest`。

私网代理和应用必须使用同一提交。固定镜像的 Dokploy 实例要先拉取两张镜像，再同时更新两个服务的镜像引用并部署。只有 `DEPLOY_ENABLED=true` 才会调用 Webhook。Webhook 只请求重新部署当前编排，不会改写固定镜像。上线后核对镜像摘要、健康状态、共享网络、匿名访问边界和数据归属。回退时一并恢复兼容的成对镜像和对应配置，保留 SQLite 数据。

### 自动登记已采纳的 Waline 反馈

可选接口：`POST /api/internal/feedback-credits`。默认关闭，不改变已有管理端登录、读者登录、公开名录或编辑投稿流程。它不是通用的管理员 API：只登记已修复的实名/昵称反馈，不能读取管理名单、创建其他类别、修改、隐藏或删除记录。

部署前按下列方式单独配置，**不要使用管理员凭据、编辑器 token 或 GitHub token 充当登记 token**：

| 变量 | 用途 |
| --- | --- |
| `COMMUNITY_FEEDBACK_HOST` | 独立服务域名（不带协议或路径），必须与读者、私网管理、恢复、编辑服务域名分离 |
| `FEEDBACK_CREDITS_TOKEN_FILE` 或 `FEEDBACK_CREDITS_TOKEN` | 随机 32–128 位 URL-safe 服务令牌；推荐以只读密钥文件挂载，二者不能同时设置 |
| `FEEDBACK_GITHUB_READ_TOKEN_FILE` 或 `FEEDBACK_GITHUB_READ_TOKEN` | 可选，独立 GitHub PR 读取令牌，用于提高公开仓库的查询限额 |
| `FEEDBACK_WALINE_BOT_USER_ID` | 自动维护者自身的 Waline 用户 ID，当前为 `65`，不为其登记反馈 credit |

在网关仅将该独立 HTTPS 域名的这一个 POST 路径转发到 community 服务，保留 Host 和 Authorization；限制请求体和请求频率。不要通过管理代理转发，不暴露 `/api/entries`、其他内部 API 或数据库，不添加 CORS。关闭功能时取消两个必需配置并取消该路由。部署前做 SQLite 一致性备份；新增的 `feedback_credits` 表保留来源、合并 SHA 和历史记录 ID，即使管理员隐藏/删除条目也不会被重试恢复。回滚旧版本可保留该附加表，不应删除原始数据。

修复流程：

1. 维护者按教材核验，确认评论是真实、促成实际内容修复且读者自愿留下公开昵称（匿名、机器人、明确不愿署名的留言不登记）。
2. 在内容 PR 的正文加入一行 `Waline-Feedback: 123`（评论 ID），PR 合并入 `AnyayayPlus/Chemistry-Note` 的 `master`，并由维护者独立核实修复已实际发布。若反馈针对另一章或图片，可以使用明确的 `Waline-Feedback: 123 | 02 微粒间作用力与物质性质/images/晶胞.svg`；请求必须传相同的 `sourcePath`。
3. 调用接口（下面 ID、PR 号和域名均为示意；不向客户端交付令牌）：

```http
POST /api/internal/feedback-credits HTTP/1.1
Host: feedback.example.test
Authorization: Bearer <独立令牌>
Content-Type: application/json

{
  "commentId": 123,
  "rootId": 123,
  "path": "/03 分子空间结构与物质性质/01 价层电子对互斥模型.html",
  "pr": 224
}
```

对于回复，`rootId` 是根评论 ID，`commentId` 是实际提出反馈的回复 ID。路径为 Waline 原始的已解码文章路径；默认关联对应 Markdown 文件。若指定 `sourcePath`，只能使用合法仓库相对 Markdown/图片路径，且 PR 正文必须包含上述带路径的精确标记。请求不接受任意名字、邮箱、类别、排序、可见性、URL 或其他字段。

服务端只从固定的 Chemistry Note Waline 公开 API 核对原评论与公开昵称，从固定的 GitHub 仓库核对 PR、目标分支、评论时间早于合并、来源标记及实际文件差异；不依赖调用方传入姓名、不读取 Waline 管理数据。需要维护者自己确认线上发布，服务端的 merged 核对并不证明 CDN 已部署。SQLite 在事务内按评论 ID、登录用户 ID 和规范化昵称去重；已有可见或隐藏条目不作任何修改。多个匿名未登录但主动留昵称的反馈按公开昵称去重，不推断真实身份。公开数据保持 `{feedbackers:[{name}]}`，不公开来源 ID、邮箱或其他身份信息。

结果：`201 registered` 新增；`200 already_recorded` 已收录或已登记（不会重新显示管理员隐藏/删除的记录）；`403` 未授权；`409 unverified_fix/conflicting_credit` 未能关联有效修复或已有记录冲突；`422` 无效请求或不符合署名条件；`429/503` 稍后重试。幂等重试使用完全相同的请求，不能因为缓存暂未更新而重复新增。现有 `/api/public` CDN 缓存策略保持不变（边缘缓存最长一天），登记后可等待重新验证或由部署方对该确切公共 URL 有权限地清理缓存。

### 生产 Compose（TCR 镜像方式优先）

推荐启用 `DOKPLOY_TCR_COMPOSE=true`：GitHub Actions 发布同一提交的两个不可变镜像，生成配对 digest 清单留档，校验并晋级 `production` / `proxy-production`，再调用 Dokploy Webhook。Dokploy 仅拉取 TCR 镜像，不从 GitHub clone 仓库。复用现有双容器 Compose 服务及变量、数据与密钥。详细见[迁移及回退说明](docs/dokploy-migration.md#tcr-镜像方式推荐)。原 Git Provider 模式仍可用于直连 GitHub 的实例。
