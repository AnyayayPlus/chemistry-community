# Dokploy：版本化 Compose 与 TCR 镜像发布

此方案保留原来的 Community Admin Compose 服务（包含 `community` 和
`private-gateway`）。不改用两个独立的 Application：私网代理依赖
`network_mode: service:community` 的本地回环鉴权。服务 ID、Compose 项目名、
现有域名及路由、SQLite 数据目录、SEER 密钥文件和外部网络都应保留。不要新建一个
空数据库，也不要使用 Fresh Volumes。

## TCR 镜像方式（推荐）

上海生产节点无需 GitHub 连通性，不配置 GitHub Deploy Key。GitHub Actions 负责构建、
版本化清单和镜像晋级；Dokploy 只拉取腾讯云 TCR 并重建原双容器。

1. 保持 `DEPLOY_ENABLED=false`，确认现有数据库一致性备份、配对回退镜像、网络与挂载。
2. 设 `DOKPLOY_TCR_COMPOSE=true`、`DOKPLOY_MANAGED_COMPOSE=false`。主分支发布会保留
   `deploy/dokploy` 的 digest 清单（仅审计，不是 Dokploy Git 来源），并校验、晋级
   两个 TCR 标签 `production`、`proxy-production`。即使部署关闭也可准备标签。
3. 用 `node scripts/render-dokploy-compose.mjs <image> <sha> <digest> <proxyDigest> tcr-production`
   一次性生成原服务的 Raw Compose 配置，保留所有实例变量、卷、挂载、路由与认证，
   将 Source 改为 Raw，禁止 Git 源拉取。后续只需要更新 TCR 镜像，不手写编排。
4. 对照不可变 digest 清单核对两个 production 标签后部署一次，按本页完成验收。
   启用 `DEPLOY_ENABLED=true` 后，工作流只在两张镜像晋级并读回正确后调用已有 Webhook。
   标签并非原子事务，中途失败不要手动部署；先核对两张标签，恢复上一个已验证配对，
   或完成本次配对后再部署。不要绕过迁移冻结，不重复触发 Webhook。

以下 Git Provider 方式**仅适用于可直接访问 GitHub 的实例**，不是上海生产的方案。

## 1. 工作原理

[部署模板](../deploy/dokploy.compose.template.yaml) 包含双容器和安全边界，所有
实例专属配置由 Dokploy 环境变量、现有文件挂载注入。它不是原样可部署的 Compose。

[镜像工作流](../.github/workflows/deploy.yml) 对 main 提交先构建/测试，再发布同一
源码提交的两个镜像；默认行为不变。设置仓库变量
`DOKPLOY_MANAGED_COMPOSE=true` 后，额外 job 才会运行：

1. 取得两次镜像发布的 digest，用模板生成一份 `compose.yaml`。两个镜像均固定
   digest，并使用 `pull_policy: always`；不再混用 latest 和旧代理 SHA。
2. 按 Git 快照一次性提交到专用分支 `deploy/dokploy`（只含 Compose 文件）。
   不包含环境变量值、账号、客户端密钥、证书或数据库。若 main 已前进，跳过旧 run；
   相同 manifest 重试不会重复提交，分支更新不用 force push。
3. 提交带 `[skip ci]`，Dokploy GitHub App 不会自动部署这次推送；只在
   `DEPLOY_ENABLED=true` 时显式向现有部署 Webhook 发送
   `ref: refs/heads/deploy/dokploy`。该 Webhook 只表示请求已入队，不代表上线成功。
   这个行为与 Dokploy v0.30.8 的分支匹配、skip 规则一致。
   模板只从经过测试并上传了两张镜像的 main workflow 生成。

保留 `MIGRATION_FREEZE` 现有语义；GitHub 仓库应允许该 workflow 的
`GITHUB_TOKEN` 向专用部署分支写入（仅生成 manifest 的 job 有写权限）。
不要在该分支存储其他配置、代码或机密。配置 [GitHub Provider](https://docs.dokploy.com/docs/core/github)
前，确认 Dokploy 的 GitHub App 对仓库及部署分支具有读取权限。

## 2. 迁移前确认

- 暂停新发布：先将仓库 `DEPLOY_ENABLED` 设为 `false`，确认没有正在运行或排队的
  部署；导出目前 Raw Compose 和环境配置到受限位置，记录正在运行的**两张**镜像
  digest、服务项目名、路径、域名和路由。备份 SQLite 并验证能够恢复。
- 核对原服务 `/data` 的**真实现有宿主目录**和 SQLite 文件，不重新初始化数据库。
  所有宿主挂载必须是现成的路径。模板的 bind 禁止自动创建不存在的目录。
- 保留原有 Dokploy File Mount `../files/account-runtime.env`，它仍通过
  `node --env-file=/run/secrets/community-runtime.env` 读取；不要把内容添加到 Git。
  正常的读者来源、管理来源、账号服务及其他现有运行配置保持原样。
- 保留 SEER 的两个不同 OAuth 账号、不同密钥/证书目录、私网网络、私网入口证明。
  两个服务保持相同的管理和恢复来源。核对旧版限制变量已按
  [身份迁移说明](authority.md) 清理，且私网入口仍要求原有 mTLS 与准入策略。
- 确认 Dokploy Server 已登录有权读取两个镜像 digest 的私有镜像仓库；GitHub Actions
  的 registry 凭据不会自动出现在部署服务器上。保留原有 registry 配置/授权，不要
  粘贴 registry 密码到 Git。

## 3. 在 Dokploy Environment 设置实例变量

将旧 Raw Compose 中的**实际值**移入原服务的 Environment（启用 Create .env file），
对现有内容做增量编辑，不覆盖整份环境变量。参见
[仅含演示值的样例](../deploy/dokploy.example.env)。

| 变量 | 原配置 / 用途 |
| --- | --- |
| `ADMIN_PASSWORD` | 保留已配置的救援密码，不重新生成 |
| `SEER_ISSUER` | 原 reader/admin OIDC issuer |
| `SEER_ACCESS_URL` | 原 reader/admin OIDC access URL |
| `SEER_SERVICE_ORIGIN` | 原 SEER 服务源 |
| `COMMUNITY_READER_CLIENT_ID` | 原 reader client ID |
| `COMMUNITY_ADMIN_CLIENT_ID` | 原 admin client ID |
| `COMMUNITY_ADMIN_ORIGIN` | 原私网管理 HTTPS origin |
| `COMMUNITY_RECOVERY_ORIGIN` | 原私网救援 HTTPS origin |
| `COMMUNITY_EDITOR_HOST` | 原 editor 服务 Host（如仍使用） |
| `COMMUNITY_DATA_DIR` | 原 /data bind 的宿主目录，不要新建 |
| `COMMUNITY_PROXY_SECRET_DIR` | 原 private-gateway 的 /run/secrets 宿主目录，入口证明为该目录的 ingress |
| `COMMUNITY_READER_SECRET_DIR` | 原 reader secret bind 源路径 |
| `COMMUNITY_ADMIN_SECRET_DIR` | 原 admin secret bind 源路径 |
| `AUTHORITY_NETWORK` | 原 authority external network 的实际名称 |

目前的 `account-runtime.env` 仍为原服务环境文件；模板显式声明的环境变量
优先于该文件。如果两者有重叠，应使用上述变量的原本有效值，不相互冲突。
尤其不要同时设置同名的 token 值与 token 文件。同一服务内无需再手写 Raw YAML。

自动反馈署名可以稍后单独开启（两项必需配置同时设置）：

```dotenv
COMMUNITY_FEEDBACK_HOST=
FEEDBACK_CREDITS_TOKEN=
FEEDBACK_GITHUB_READ_TOKEN=
FEEDBACK_WALINE_BOT_USER_ID=65
```

`COMMUNITY_FEEDBACK_HOST` 必须是新的独立 Host，和站点、私网管理、恢复及编辑入口
分离；`FEEDBACK_CREDITS_TOKEN` 推荐由服务器端 secret provider 注入，使用
`openssl rand -hex 32` 生成的独立值；不复用管理/编辑器/GitHub token。
GitHub 读取 token 可选。当前模板直接转发 Environment 中的三个可选变量；
若改用密钥文件，需要额外配置只读 File Mount 和 `_FILE`，同时去掉同名直接值；
不要把 secret 文件目录整体公开给代理。未配置时接口关闭。

网关必须将独立 HTTPS host 的 `POST /api/internal/feedback-credits` 转给
`community:3000`，保留 Host、Authorization，限制请求体和频率，不开放私网管理、
其他私有接口或数据库。可先保持两项为空，路由准备好再一起启用。应用也会拒绝
其他 Host、方法、带 Origin/Cookie 或无有效 token 的请求。实际注册流程见
[README](../README.md#自动登记已采纳的-waline-反馈)。

## 4. 初始化部署分支并切换（需单独批准）

1. 确保 PR 已合并、`DEPLOY_ENABLED=false`、`MIGRATION_FREEZE` 未启用。
   设置 `DOKPLOY_MANAGED_COMPOSE=true`，在 main 手动运行镜像工作流。
   等待 `sync-dokploy-compose` 成功，核对 `deploy/dokploy` 上的
   `compose.yaml` 两个 digest 和源码 SHA；现网此时不部署。
2. 原 Community Admin 对象 General → Provider 由 Raw 改为 GitHub，
   选择当前仓库、分支 `deploy/dokploy`、Compose Path `./compose.yaml`。
   继续使用原 Compose 项目名与服务名，不创建另一份 Compose 应用。不要点
   Fresh Volumes。Environment 保留已有配置和 File Mount；检查实际渲染结果
   （不要把含机密的 Preview Compose 输出公开）。检查两张镜像的服务器访问权限，
   域名、标签、网络、数据库路径、密钥文件与旧服务一致。
3. 选择原服务的普通 Deploy，等待两个容器均运行，community healthcheck 通过，
   两个镜像 digest 与 manifest 一致；确认私网代理共享的是**新** community 的网络
   命名空间。不要仅把 Webhook HTTP 200 当作上线成功。
4. 从公开入口检查 `GET /api/public` 数据（反馈者、赞助者数等）和匿名读者功能；
   核实普通公网请求不能访问管理员接口；验证原私网管理员登录、救援入口、现有
   读者登录和代理鉴权，不变更或泄露账号机密。启用反馈接口后，确认无 token 的
   请求拒绝，且该独立域名的其他 API 全部拒绝；不伪造实际反馈写数据库。
5. 全部通过后，保持 Dokploy Autodeploy 开启、Watch Paths 为空或含 `compose.yaml`，
   将 `DEPLOY_ENABLED=true` 恢复，使后续 main 的成功镜像发布由显式 Webhook
   触发同一 Compose 服务。不要同时添加第二个针对部署分支的外部自动部署 Webhook。

## 5. 回退

任何检查失败先关闭 `DEPLOY_ENABLED`，停止新的部署请求。恢复原 Raw Provider、
原 Compose/Environment/挂载/路由和**之前核对过的两张配对镜像 digest**，普通 Deploy
后复查原数据库与权限。不要清空或重新导入数据。必要时按备份演练恢复 SQLite，
而不是直接覆盖运行中的数据库。

如只需回退应用版本，可在部署分支新提交上一份配对 manifest，人工部署该提交；
不要强制重写分支历史。防止下一次发布覆盖回退时，先暂停启用的工作流。
回到 Raw 时取消 `DOKPLOY_MANAGED_COMPOSE`，确认旧部署方式正常后再重启发布。
