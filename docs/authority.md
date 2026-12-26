# 化学社区接入 SEER Authority

SEER Authority 使用独立的 PostgreSQL。社区 SQLite 保存读者账号、投稿、核验记录和业务会话。管理权限由 SEER 的 `chemistry-admin` 准入策略和在线复核决定。密码救援使用独立的私网入口。下表中的示例主机名需替换为实际的 HTTPS 源。

## 应用契约

| 项目 | 投稿读者 | 私网管理 |
| --- | --- | --- |
| 登记代号 | `chemistry-reader` | `chemistry-admin` |
| 固定回调 | `https://notes.example.org/api/account/oidc/callback` | `https://admin.example.org/api/admin/oidc/callback` |
| 浏览器起点 | `COMMUNITY_SITE_ORIGIN` | `COMMUNITY_ADMIN_ORIGIN` |
| 配置前缀 | `COMMUNITY_OIDC_` | `ADMIN_OIDC_` |
| 准入条件 | 当前邮箱已验证、本地账号启用、已核验读者关联 | 通过 EasyTier 访问，由 SEER 核验私网来源、`chemistry-community-administrators` 组成员资格和本次 TOTP |
| 会话 | 最长 7 天 | 空闲 30 分钟，绝对 4 小时。只有成功写入名单才刷新本地活动时间 |

两端都使用 `openid profile email`、机密 Web 客户端、授权码、S256、RS256 和精确回调。每个用途单独配置以下后缀。标识取自登记结果。两个客户端不能共享密钥、服务身份或浏览器 Origin。

- `MODE` 默认为 `authority`，新中心使用 `client_secret_basic`。仅在明确回退时指定 `legacy`，按原提供方使用 `client_secret_post`，只识别已人工核验的旧关联。
- `ISSUER` 是完整签发方 URL，含原有路径并精确匹配末尾斜杠。新中心的目标路径是 `/api/auth`。`CLIENT_ID` 和 `CLIENT_SECRET_FILE` 来自该用途的独立登记。
- `ACCESS_URL` 必须是同一中心的规范 HTTPS 服务 Origin 加 `/internal/v1/access`，末尾无斜杠、查询或片段。`ACCESS_SECRET_FILE` 为该客户端独立的 Bearer 服务身份。`legacy` 模式清空本用途所有 `ACCESS_` 配置。中心故障不会触发自动回切。
- `VERSION` 是额外的非敏感配置版本，轮换密钥或改变信任规则时递增。签发方、客户端、回调、模式、复核地址变化也会使对应用途的旧事务和本地会话失效。
- 机密配置使用受限挂载文件。同名值与 `_FILE` 只能二选一。只在本机回环测试允许使用 HTTP。服务启动前确认进程环境实际包含上述变量。仓库根 Compose 模板未传递所有新增字段，可叠加本目录的 [Compose 示例](authority-compose.yaml)，另行挂载相应文件。禁止把秘密写入 Compose、命令行、仓库或日志。

### P5 服务网关和 Docker 挂载

服务端使用与公开签发方不同的 DNS 主机名。按中心声明填写服务地址，例如 `https://access.authority.test:9443/internal/v1/access`。建议同时给社区配置 `SEER_SERVICE_ORIGIN`，例如 `https://access.authority.test:9443`。配置后应用要求该值与两个用途的服务 Origin 精确一致。端口应与网关核对的 Host 一致。禁止将公开入口、私网浏览器入口或运维入口当作服务入口。

| 读者变量 | 管理变量 | 文件内容 |
| --- | --- | --- |
| `COMMUNITY_OIDC_ACCESS_CERT_FILE` | `ADMIN_OIDC_ACCESS_CERT_FILE` | 服务客户端的 PEM 叶证书及所需中间链，叶证书在前 |
| `COMMUNITY_OIDC_ACCESS_KEY_FILE` | `ADMIN_OIDC_ACCESS_KEY_FILE` | 分别与叶证书匹配的 PEM 私钥，两个用途的密钥必须不同 |
| `COMMUNITY_OIDC_ACCESS_CA_FILE` | `ADMIN_OIDC_ACCESS_CA_FILE` | 验证网关服务端的 PEM CA，可使用相同信任根 |

两个客户端证书都由网关信任的服务客户端 CA 签发。社区只持有自身证书、私钥和验证网关所需的 CA。不要挂载网关私钥、签发 CA 私钥或服务入口证明。中心实验中的 `server.ca` 用于社区验证网关，`service.ca` 由网关用来验证社区。

将各用途的文件通过 Docker secrets 或只读卷挂入容器，变量设为容器内的绝对路径，例如 `/run/secrets/reader.crt`、`/run/secrets/reader.key`、`/run/secrets/admin.crt`、`/run/secrets/admin.key`、`/run/secrets/server.ca`。叠加配置只传文件路径，需在部署侧添加挂载。HTTPS 接入仅接受三个文件变量。缺失、不可读、过期、错配或复用客户端密钥将阻止启动。更新后重启社区及通知进程，按用途递增 `VERSION`。无 TLS 的 HTTP 仅限非生产回环合成测试。

服务客户端使用独立的 Node HTTPS 连接，启用 TLS 1.2 以上、SNI、服务端 CA 和主机名验证，不跟随重定向。仅向上述服务地址下的 `exchange`、`check`、`release`、`notices` 发 POST，同时携带对应 Bearer。网关重建服务入口证明。发现、JWKS、Token、UserInfo 和浏览器访问不使用该客户端证书。服务请求不传浏览器身份或 Origin，正文上限 17,000 字节。

### 登录与退出

管理端使用 npm 发布的 `@seeridia/authority`、`@seeridia/authority-react` 和 `@seeridia/authority-server`。三个包固定为 `0.2.0`。取消或失败后的重试按钮使用 `@seeridia/authority/brand/button.css` 的 `.seer-button` 和随包提供的原版 SEER 花标。升级时一起更新版本及 pnpm 锁文件，运行单元测试和浏览器验收。

私网 SSO 入口通过 `GET /api/admin/login-options` 声明 `sso` 与 `sdk`。首次打开页面后直接显示 SDK 表单，使用 `mode: "embedded"`，关闭弹窗和整页跳转回退。父页只持有登录事务的浏览器证明。密码、动态码和授权确认只交给身份中心。SDK 核对消息的来源、发送窗口和本次登录标识，定期向 `complete` 查询结果，收到同源回调通知后立即查询。若返回的账号与在线会话不一致，需重新登录。

管理端的 `SEER_FRAME_ORIGIN` 默认为 `https://id-embed.seeridia.link`，通过 EasyTier 访问。生产使用独立的 HTTPS 主机，不能填路径或尾斜杠。SEER 管理台中为 `chemistry-admin` 登记的嵌入来源是 `https://chemistry-community.seeridia.link`，回调为该来源下的 `/api/admin/oidc/callback`。请保留私网、权限组及本次二次验证条件。公网表单域名不能提供私网证明。

下表路径均相对于 `/api/admin/oidc`。

| 方法 | 路径 | 作用 |
| --- | --- | --- |
| POST | `/login` | 发起 SDK 登录。首次打开时自动嵌入，重试时创建新的登录标识 |
| GET | `/callback` | 处理中心回调。框架返回同源空白确认页，仅唤醒原页，不传身份和凭据 |
| POST | `/complete` | 原页凭浏览器证明和本次登录标识领取结果，发证前再次复核 |
| POST | `/cancel` | 取消匹配的登录，撤销尚未送达浏览器的对应会话 |
| GET | `/session` | 在线复核，只返回界面需要的管理身份信息 |
| POST | `/logout` | 撤销本地会话及未完成登录，释放中心准入 |

管理端的登录事务保存在 `community_sdk_logins`。首次登录通过 `chemistry-admin` 准入和在线复核后，社区直接签发管理会话，不创建本地账号、身份关联或待核验记录。界面成功读取 `GET /api/entries` 后才显示名单。

在 `community_sessions` 中，SEER 管理会话（`purpose='admin'`）记录 `admin_subject` 和 `access_id`。`account_id` 保存由 `(issuer, clientId, subject)` 派生的稳定不透明 ID，`identity_link_id` 为空。即使同一人也有读者账号，两者的 ID、会话和权限仍相互独立。社区不根据邮箱或读者关联授予管理权。

读者仍按已核验的身份关联登录。首次登录时若需核验，读者会收到核验编号，社区释放本次准入，不签发会话。完成[读者核验](#读者和旧身份绑定)后重新登录。显式配置的 `legacy` 只接受该用途已核验的旧关联。

### 准入、复核与撤权

在 `authority` 模式下，回调核验浏览器、state、nonce、PKCE、签名、单一受众、签发方、主体和 UserInfo，随后调用 `POST /exchange`，只发送 `idToken`。收到有效的 201 响应后才处理本地会话。结果未知时重新登录，禁止重放。

受保护请求逐次调用 `POST /check`，只发送 `accessId`。即使中心允许复用普通读取结果，社区仍不缓存。仅接受 200、匹配的记录、未到期的 UTC 时间及合法复用上限。期限取本地与中心的较早者。403 清除会话，服务故障、超时、限流和格式错误返回 503。迟到的允许结果不能覆盖后来的拒绝。

读者回调先领取一次性登录事务，完成中心交换后，在同一 SQLite 写事务内消费仍有效的记录并建立会话。嵌入式管理登录在 `/complete` 复核通过后建立会话。退出会删除本地会话，取消当前浏览器同一用途的未完成登录。迟到的准入会释放，不能再建立会话。其他设备和用途不受影响。

本地退出提交后再调用 `POST /release`。仅 204 算确认。仅此幂等操作在连接失败、超时或 5xx 后间隔 100 毫秒重试一次，每次上限 1.8 秒。重定向、4xx 和限流不重试。其他服务请求单次上限 4 秒。仍未确认时保留本地退出结果，退出响应附带 `X-Community-Release: unconfirmed`。进程按用途输出 `community_release_unconfirmed` 告警和累计 `confirmed`、`retried`、`unconfirmed` 计数，不包含凭据、请求内容或身份编号。可通过客户端 `releaseStats()` 读取本进程计数。检查网关信任链、服务认证与可用性，孤立记录最迟按中心期限失效。

## 路由与恢复

1. 公网社区入口只转发 `GET/HEAD /api/public` 和 `/api/public/editor-contributors`。主站按原 Host 转发 `/api/account/*` 与 `/u/<公开标识>`。回调、账号与管理响应绕过边缘缓存。投稿返回路径只允许站内文章。短域保持只读，可通过「在主站打开本页」保留路径、查询和段落。主站沿用原编辑开关，不在短域签发会话。
2. 私网网关先限制 EasyTier 来源，移除外部同名头，仅在管理和独立恢复路由注入 `X-Community-Ingress`。服务端配置 `ADMIN_TRUSTED_PEERS` 为逗号分隔的实际直连代理 IP，`ADMIN_INGRESS_SECRET_FILE` 为独立入口证明文件。入口证明由随机字节生成，使用 32 到 128 个无填充 Base64URL 字符，两个进程使用相同校验。不能仅靠 Host 或转发 IP 放行。管理端静态资源、登录、回调、`/api/entries` 及退出都走该网关。
3. 生产启用密码时必须显式配置 `COMMUNITY_RECOVERY_ORIGIN`，推荐用 `ADMIN_PASSWORD_FILE` 提供密码。即使管理 OIDC 未启用，救援主机名也必须与已配置的管理和读者主机名分开，仅改变端口无效。救援入口独占 `/api/login` 和 15 分钟内存会话，不依赖 SEER，仅限私网访问。仅非生产、回环开发且未配置管理 OIDC 时允许沿用本地管理入口。旧密码会话不能沿用。
4. 编辑器使用原 `EDITOR_ACCOUNT_URL`、`EDITOR_CONTRIBUTIONS_URL`、`EDITOR_ACCOUNT_COOKIE` 和 `EDITOR_CONTRIBUTIONS_TOKEN`，开启 `EDITOR_REQUIRE_ACCOUNT=true`。社区将 `COMMUNITY_EDITOR_HOST` 设为两个私有请求的 Host，含非默认端口，不含协议与路径。网关禁止把 `/api/internal/*` 暴露到公网。编辑器只向身份接口转发读者会话。身份响应仍有 `accountId`、`name`、`email`、`profileUrl`、`submissionsUrl`。其中 `email` 为一次性不可投递别名，编辑器须原样回传，不发信用、不记录。登记前在 60 秒内消费别名并再核验原会话，失败时用原草稿重试。稿件和 PR 幂等性依赖现有稳定账号及提交编号。公开响应不返回邮箱。该约定已用 `vitepress-inline-editor@0.1.0-beta.4` 验证。

### 私网代理与笔记站的检查

[私网代理](../server/private-proxy.mjs)作为独立进程运行，使用 `network_mode: service:community`，上游为回环的 3000 端口。两个容器均不发布宿主机端口。代理以非特权用户运行，只读挂载 `/run/secrets` 中的 `gate.key`、`gate.crt`、`edge-ca.crt` 和 `ingress`，不挂载社区数据库或客户端凭据。用 `docker build --target private-proxy` 单独构建。设置两个容器一致的管理和救援源。仅启用一种入口时，代理只配置对应的源，另一主机名会被拒绝。启用密码时必须保留救援入口。社区配置 `ADMIN_TRUSTED_PEERS=127.0.0.1`，单独挂载入口证明。

入口先判断真实的私网对端，再以独立客户端证书连接代理的 8443 端口。代理验证客户端证书、Host、方法和写请求的 Origin，仅转发允许的路径和请求头。社区重新部署后，确认代理仍然共享新容器的网络命名空间。

| 检查点 | 预期 |
| --- | --- |
| 私网管理、救援各自的 `GET /api/admin/login-options` | 管理仅允许 SSO，救援仅允许密码，均禁止缓存 |
| 未登录的 `GET /api/entries` | 私网返回 401，私网外拒绝访问入口 |
| 编辑器内部路由 | 两个浏览器入口均拒绝 |
| 笔记主站匿名 `GET /api/account/session` | 401，`private, no-store`。代理保留主站 Host 并清除外来入口证明 |
| 笔记短域的账号请求 | 保留短域主机名，拒绝账号访问。公开贡献仍可读 |

回调返回 403 表示登录条件未满足，读者也可能处于待核验状态。管理登录被拒时，检查私网入口和 SEER 的 `chemistry-admin` 准入策略。503 表示身份服务暂时不可用。其他内部异常返回 500，可按 `community_callback_failed` 和登录用途核查，日志不含参数、账号或错误正文。

笔记站出现 502 时，先核对容器名解析和直连上游。直连带主站 Host 为 401、代理却为 403 时检查 Nginx 的 `proxy_set_header Host $host`。读者回调不记录带参数的请求行。不要通过放宽社区来源检查来修复代理配置。

## 迁移前准备

**切换到新版 SEER 管理登录前，先移除 `ADMIN_OIDC_ENROLL_ONLY`、`ADMIN_OIDC_SUB` 和 `ADMIN_OIDC_SUB_FILE`。** 检查部署环境、Compose 覆盖文件和容器最终配置。若第一项仍为 `true` 或后两项任一非空，服务会拒绝以 `authority` 模式启动。单独保留旧版配置供回退使用。

切换前核对 SEER 中 `chemistry-admin` 的组成员和准入策略，先在私网验证独立密码救援入口。已有的本地管理关联不影响 SEER 准入，不必删除或重新绑定。

先用隔离副本。维护命令只接受显式 `DATABASE_PATH` 指向的已有文件。先停所有写入，包括后台合并检查、编辑器回调、通知消费者和旧服务。使用权限受限的独立备份目录，每个目标必须不存在。SQLite Backup API 包含已提交的 WAL 内容。验证备份可读、完整性、外键和数据摘要后，再继续下一步。

```sh
node server/migrate-accounts.mjs backup "$BASELINE"
node server/migrate-accounts.mjs expand
node server/migrate-accounts.mjs verify "$BASELINE"
```

`expand` 追加关联、核验、决策、会话及事务字段，不猜测旧用途。旧二进制存在按列位置插入的代码，扩展后仅运行兼容版本。

## 读者和旧身份绑定

本节仅适用于读者和显式启用的 `legacy`。只切换 SEER 管理登录时，直接进入[分用途切换](#分用途切换通知和回退)。

- 核验 **SEER 读者**时，在受控终端只读核对原账号和 `community_identity_reviews` 记录。按读者提供的核验编号、客户端、用途、签发方、稳定主体和观察时间核实归属。编号和邮箱都不能单独证明账号归属。已有账号用 `link`，确认是新读者后用 `new-reader`。
- 显式启用 **`legacy`** 时，核对旧应用配置、原账号和登录控制权。按原用途分别执行 `legacy` 绑定，无法确定用途时保持未分配。保留各自的业务账号和禁用状态。

不要将个人资料或认证材料写进工单。用受保护的输入文件提交单条决定。

```sh
node server/migrate-accounts.mjs review < "$PROTECTED_REVIEW_INPUT"
```

标准输入为单个 JSON 对象。共同字段是 `action`、`purpose`、`operator`、`batch` 和 `evidence`。后三项使用可追溯的非敏感引用，限 1–128 个字母、数字、点、下划线、冒号或连字符。

| `action` | `purpose` | 另需字段 | 条件和处理 |
| --- | --- | --- | --- |
| `legacy` | `reader` 或 `admin` | `accountId`、`publicId`、`original.issuer`、`original.subject` | 四项与原账号及旧应用配置吻合后建立旧关联 |
| `link` | `reader` | `reviewId` 加上述四项，或 `reviewId`、`accountId`、`publicId`、`original.linkId` | 确认新身份和原账号同属一人。可引用已有活动关联，禁止替换已有主体或重写稿件 |
| `new-reader` | `reader` | 仅 `reviewId` | 排除待迁移账号和同邮箱冲突。下次登录再次验证同一身份和邮箱后，在同一事务建号并关联 |

读者核验记录和新读者批准的有效期均为 24 小时。邮箱变化要求重新核验。`linked` 或 `new` 表示已作决定，`missing` 或 `conflict` 返回状态 2 并进入核查，异常返回 1。核查时检查决策表与本地台账，修正事实后用新的证据引用重做。重复提交相同输入应只产生一次决策和至多一条关联。切换前核对未分配、待核验、冲突和禁用数量。读者和 `legacy` 均不能使用已停用的本地账号登录。

若 `issuer` 或 `subject` 仍为 `NOT NULL`，`new-reader` 会提示先重建并返回状态 1，保留待核验状态，不写审批决定。完成 `rebuild` 和验证后可在有效期内重交原核验输入。旧身份关联不依赖此重建。

```sh
node server/migrate-accounts.mjs rebuild "$BEFORE_REBUILD"
node server/migrate-accounts.mjs verify "$BEFORE_REBUILD"
```

重建会再次备份。在事务外关闭外键动作，事务内复制父表、恢复索引与触发器、比较全部业务记录及对象，运行完整性和外键检查。异常时回滚并恢复原连接设置。成功后再检查一次。对比基准允许增加记录，核对原账号、署名、禁用标志、身份和每条旧投稿归属。合法改名等也会引发差异，需要人工复核。禁止用旧快照覆盖后续投稿。

## 分用途切换、通知和回退

完成[迁移前准备](#迁移前准备)后，暂停对应入口，停止共用数据库的旧进程。只执行本次切换用途对应的清理命令。

- 切换管理端执行 `node server/migrate-accounts.mjs clear admin`。
- 切换读者端执行 `node server/migrate-accounts.mjs clear reader`。

更新该用途的配置后再启动兼容版本。共用数据库的实例必须使用相同配置，避免并行切换。确认旧会话已失效，再按用途检查。

- 管理端从私网登录，确认获准的 SEER 用户首次登录即可读取名单，未新增社区账号或身份关联。确认移出管理组后原会话无法继续使用，读者会话和公网请求都不能访问管理接口。
- 读者重新登录后核对原主键、主页、公开署名、已合并和待审记录。

### 撤权通知

可选的通知命令一次领取一个批次，使用显式 `DATABASE_PATH`、对应的 `ACCESS_URL`、服务 Bearer 及该用途的 mTLS 三个文件，无需 OIDC 客户端密钥。按用途单实例调用，上一次结束后再运行下一次。逐请求复核始终启用。

```sh
node server/access-notices.mjs reader
node server/access-notices.mjs admin
```

`POST /notices` 使用 `action=claim` 领取至多 25 条。只按用途和 `accessId` 清除，保留 7 天撤权标记，防止早于回调的事件丢失。事务提交后逐项以 `action=ack`、`id`、`lease` 确认，同一批确认并发数为 1。未确认由中心退避重投，重复事件不清除用户的新会话。命令只输出计数，失败后保留已提交的清除结果。

### 回退

先暂停受影响的入口，按用途清理会话和登录事务。保留已有身份关联和新增投稿，不改另一用途的配置。

- 回退应用版本时，**同时恢复旧版应用、配套私网代理和该版本的原配置**。确认旧版兼容当前表结构，不能只换镜像或用旧数据库覆盖新投稿。
- 仅回退读者登录时，可将 `COMMUNITY_OIDC_MODE` 设为 `legacy`，恢复原提供方的完整配置与路由，移除读者的所有 `ACCESS_` 配置。登录依赖原提供方的组和 MFA 策略及已核验的旧关联，不再经过 SEER 在线复核。只有新身份的用户需暂停登录并人工恢复。
- 当前管理界面仅支持 SEER SDK 和独立密码救援。恢复旧管理提供方必须同时恢复支持该登录方式的前端、后台和私网代理。旧后台仍要求指定的管理员主体及已核验的关联。

回退后再次运行 `verify`，分别检查受影响的入口和独立私网救援入口。

## 复现本地验收

使用 Node.js 24.24.0、SQLite 3.54.1、仓库锁定的 pnpm 依赖和 `openid-client@6.9.1`。管理端浏览器测试使用本仓库的 Playwright。读者端联调另需相邻 `Chemistry-Note` 已安装的编辑器、VitePress、Playwright 和 Chromium。中心联调需要相邻 `seer-authority` 的 P5 网关与实验工具、已安装的依赖、可运行的 embedded-postgres 和支持 `-addext` 的 OpenSSL。各项测试只使用临时数据库和合成资料。

```sh
env -i HOME="$HOME" PATH="$PATH" node --test tests/*.test.mjs
pnpm exec playwright install chromium --only-shell
pnpm run test:admin
env -i HOME="$HOME" PATH="$PATH" node --test tests/integration/editor.mjs
sh tests/integration/authority.sh ../seer-authority
```

- V18 覆盖重复迁移、已提交 WAL、索引、触发器、外键级联保护、重建中断、归属错位、冲突、禁用和新增投稿后的双向回退。
- V19 使用笔记站真实主题与编辑器，在临时站点跑主站和短域、登录取消、草稿恢复、重复确认、模拟仓库合并、原文页与个人主页。未打开真实 PR。
- V20 验证两种用途在交换期间退出、逐次复核、撤权、管理写入、密码救援、释放失败及单批 25 条串行确认。真实中心联调在临时目录使用 Better Auth、独立 PostgreSQL，直接导入未改写的 `ops/gateway.mjs`，通过 `createGateway` 注入本次合成证书和临时上游端口，仅监听回环。读者浏览器和公开 OIDC 请求经过 public TLS，模拟管理浏览器使用独立的 private 客户端证书，四个服务动作经过 service mTLS 和 Bearer。网关重建两种入口证明。覆盖公网管理授权拒绝、独立证书、缺证、错证、错 CA、SNI、Host、主机名不符、禁止重定向、两套回调、管理 TOTP、移组、通知确认和退出。未更改本机 hosts 或系统信任库。
- 未验证实际 EasyTier、线上证书与容器挂载、生产用户归属、线上旧提供方和真实仓库写入。以上操作不启动生产服务，不代表完成部署。
