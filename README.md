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

私网管理端使用 [SEER SDK](https://github.com/Seeridia/seer-sdk) 的 React 与 Node.js 包。点击「使用 SEER 登录」，在原卡片内完成密码、动态码和授权确认。凭据只提交给 SEER 私网表单。

SEER 按 `chemistry-admin` 的准入策略核验私网来源、管理组成员资格和本次 TOTP。首次获准即可登录，社区不创建本地账号或身份关联，每次受保护的管理请求都要通过在线复核。读者仍需核验并绑定社区账号。两端分别配置客户端、服务凭据、证书和回调，会话互不通用。

**升级 SEER 管理登录前**，先从部署配置和容器环境中移除 `ADMIN_OIDC_ENROLL_ONLY`、`ADMIN_OIDC_SUB` 和 `ADMIN_OIDC_SUB_FILE`。旧限制仍生效时，新版会拒绝启动。回退旧版时须同时恢复原配置。详见[身份接入、迁移与恢复](docs/authority.md)。

笔记站网关按路径将读者登录、回调、会话、署名、本人投稿、退出和 `/u/<公开ID>` 转给社区服务。公开署名使用 `GET /api/public/editor-contributors`；私网管理接口由内网入口提供。登录、回调、读者资料和本人投稿绕过边缘缓存。编辑器使用 `EDITOR_ACCOUNT_URL` 向私有 `POST /api/internal/editor-identity` 核实会话，使用 `EDITOR_CONTRIBUTIONS_URL` 登记稿件，两者使用同一个服务凭据。编辑器将 `EDITOR_ACCOUNT_COOKIE` 设为 `__Host-cc_reader`（HTTP 本地开发为 `cc_reader`），只转发笔记站的读者会话。

部署前用 SQLite 一致性备份保留当前数据，并核对既有卷实际挂载到 `/data`。新版本追加账号表及投稿状态字段，旧格式记录可以继续读取。Compose 的默认项目名沿用旧目录名以复用已有本地卷，已有自定义项目名的实例继续使用其项目名。发布后核对匿名获取名单、当页署名，读者只能在投稿时登录，私网管理角色可编辑原有名单。

## 镜像交付

推送 `main` 后，GitHub Actions 先检查构建、权限测试和浏览器登录流程。`MIGRATION_FREEZE=true` 会跳过发布。应用使用 `sha-<commit>` 标签，私网代理使用 `proxy-sha-<commit>` 标签。应用同时更新 `latest`。

私网代理和应用必须使用同一提交。固定镜像的 Dokploy 实例要先拉取两张镜像，再同时更新两个服务的镜像引用并部署。只有 `DEPLOY_ENABLED=true` 才会调用 Webhook。Webhook 只请求重新部署当前编排，不会改写固定镜像。上线后核对镜像摘要、健康状态、共享网络、匿名访问边界和数据归属。回退时一并恢复兼容的成对镜像和对应配置，保留 SQLite 数据。
