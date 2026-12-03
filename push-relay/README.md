# push-relay：通知中转站

各台 CoTeam 服务器把「某个会话停下来了」交给它，它再发到用户的 iPhone。Apple 的推送密钥只放在这里，别人自己部署的服务器不需要、也拿不到。

- 手机应用向中转站登记自己的 Apple 推送编号，换回一张随机的**通知凭证**（`handle`），一台服务器一张，交给那台服务器。
- 服务器带着凭证来发通知，只能给出种类、标题、路径；正文是中转站按种类拼的固定句子。
- 中转站只存凭证的 SHA-256、推送编号、环境和几个时间。**通知内容（标题、路径、密文）不存、不记日志。**

零依赖的 Node TypeScript（Node 22.18 以上直接跑 `.ts`），用 `node:sqlite` 存凭证，用 `node:http2` 和 `node:crypto` 连 Apple 推送服务。它不被 codeg、前端、控制面的任何代码引用，根目录的 eslint、tsc、vitest、prettier 也不管这个目录。

## 接口

都是 JSON。出错统一为 `{ "error": { "code": "<固定英文>", "message": "<中文>" } }`。请求体超过 8 KB 回 413 `too_large`；不是合法 JSON、缺字段、字段不合规回 400 `invalid_request`；超了限速回 429 `rate_limited`，带 `Retry-After`（秒）。

| 谁调 | 接口 | 请求 | 回 |
| --- | --- | --- | --- |
| 任何人 | `GET /healthz` | — | `{ "ok": true }` |
| 手机应用 | `POST /v1/handles` | `{ apnsToken, env, bundle }`：`apnsToken` 是 64 到 200 位十六进制；`env` 是 `production` 或 `sandbox`；`bundle` 必须等于 `APNS_BUNDLE` | `{ id, handle }`：`id` 是 16 位十六进制的公开编号；`handle` 是 `cph_` 开头的凭证，**只在这一次返回** |
| 手机应用 | `PUT /v1/handles/{id}`，带 `Authorization: Bearer <handle>` | `{ apnsToken, env }` | `{ ok: true }` |
| 手机应用或服务器 | `DELETE /v1/handles/{id}`，带凭证 | — | `{ ok: true }`；之后这张凭证调什么都是 404 |
| 服务器 | `POST /v1/push`，带凭证 | `{ kind, title?, toolKind?, path, group?, enc? }`，见下一节 | `{ ok: true }`；410 `gone`（这部手机收不到了，凭证已作废，调用方删掉登记）；502 `apns_failed`；503 `apns_unconfigured` |

凭证不存在、和 `{id}` 对不上、没带 `Authorization`，一律回 404 `not_found`，不区分是哪一种（免得被人拿来探测编号）。

### 发通知：`POST /v1/push`

| 字段 | 要求 |
| --- | --- |
| `kind` | 必填，`finished`、`awaiting`、`errored` 之一 |
| `path` | 必填，以 `/` 开头、不能以 `//` 开头，最长 512 个字符。手机点开通知时打开这台服务器的这个路径 |
| `title` | 可选，会话标题，最长 120 个字符（超了截断） |
| `toolKind` | 可选，`awaiting` 时等的是哪种权限 |
| `group` | 可选，最长 64 个字符；同一组的通知在手机上叠在一起 |
| `enc` | 可选，最长 3000 个字符；第二步的密文，原样转发，中转站自己不做任何加解密 |

不合规回 400 `invalid_request`。正文是中转站按 `kind` 拼的固定句子（第一版只有中文），服务器给不了别的文字：

| 情况 | 通知标题 | 正文 |
| --- | --- | --- |
| `finished` | `title` | 跑完了 |
| `errored` | `title` | 出错停下了 |
| `awaiting` | `title` | 在等你 |
| `awaiting` 且带 `toolKind` | `title` | 在等你批权限：运行命令 / 改文件 / 删文件 / 移动文件 / 读文件 / 搜索 / 访问网络（`execute` / `edit` / `delete` / `move` / `read` / `search` / `fetch`），其它值写「使用工具」 |
| 没有 `title` | CoTeam | 有会话停下来了 |
| 带 `enc`（忽略 `title`） | CoTeam | 有会话停下来了 |

发给 Apple 的内容另带：默认提示音；`thread-id` 是 `group`（有的话）；自定义字段 `cid`（这张凭证的 `id`，手机靠它认出是哪台服务器）和 `path`。带 `enc` 时加 `mutable-content: 1`，把 `enc` 放进自定义字段 `enc`，**不放** `path`。

Apple 的结果怎么回：

| Apple | 中转站回 |
| --- | --- |
| 200 | `{ ok: true }`，记下这张凭证的最近发送时间 |
| 410；或 400 且原因是 `BadDeviceToken`、`DeviceTokenNotForTopic` | 删掉这张凭证，回 410 `gone` |
| 其它失败、连不上、10 秒没回应 | 502 `apns_failed`，不重试，由调用方决定 |

连 Apple 用 HTTP/2：`POST /3/device/<apnsToken>`，按凭证的 `env` 发到 `api.push.apple.com`（正式）或 `api.sandbox.push.apple.com`（沙盒）；头带 `apns-topic`（`APNS_BUNDLE`）、`apns-push-type: alert`、`apns-priority: 10`、`apns-expiration`（一小时后）和 ES256 签的 JWT（同一个最多用 50 分钟，Apple 说过期了就提前换）。每个主机一条连接，复用；Apple 断开以后下次发送时重连。中转站那台机器要能直接连这两个主机的 443 端口。

### 限速

内存里的滑动窗口，重启清空：

| 什么 | 上限 |
| --- | --- |
| 每张凭证 `POST /v1/push` | 每 10 分钟 30 次 |
| 每个来源地址 `POST /v1/push` | 每 10 分钟 600 次 |
| 每个来源地址 `POST /v1/handles` | 每小时 10 次 |

凭证的清理：同一个 `apnsToken` 名下最多 50 张，再登记（或更新到这个编号上）时删掉最久没用过的那张；超过 90 天没发过通知、也没更新过的凭证，启动时和之后每天清一次。

## 环境变量

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `PUSH_RELAY_LISTEN` | `127.0.0.1:8787` | 监听的「主机:端口」，IPv6 写成 `[::1]:8787` |
| `PUSH_RELAY_DB` | `push-relay.db`（当前目录） | 凭证库文件路径。新建时权限设成 600 |
| `PUSH_RELAY_TRUSTED_PROXIES` | 空 | 逗号分隔的反向代理地址。对端是其中之一时，来源地址取 `X-Forwarded-For` 的最后一个值；否则一律用对端地址、忽略这个头 |
| `APNS_KEY_FILE` | — | Apple 推送密钥（`.p8`）的路径，文件权限 600 |
| `APNS_KEY_ID` | — | 这把密钥的编号 |
| `APNS_TEAM_ID` | — | Apple 开发者团队编号 |
| `APNS_BUNDLE` | `ai.coteam.app` | 手机应用的 bundle id；只收这个应用的登记 |

`APNS_KEY_FILE`、`APNS_KEY_ID`、`APNS_TEAM_ID` 少一个就当没配：服务照常启动，`POST /v1/push` 回 503 `apns_unconfigured`。三个都配了但密钥文件读不出来、不是合法的 `.p8`，启动时报错退出。

## 日志

每个请求往标准输出写一行 JSON：时间、方法、路由模板（如 `/v1/handles/{id}`，不是原始路径）、状态码、凭证 `id`（认出来了的话）、来源地址、耗时（毫秒）；发过 Apple 的再带 Apple 回的状态码（`apns`，连不上记 0）和原因（`reason`，Apple 的固定英文）。不记请求体，所以标题、路径、密文、凭证明文、推送编号都不会出现在日志里；数据库里也不存通知内容。

## 运行

```bash
cd push-relay
npm test              # node --test，不连外网、不需要 Apple 密钥
node src/main.ts      # 启动；收到 SIGTERM / SIGINT 时关掉连接和数据库再退出
```

## 部署

`deploy/push-relay.service` 是一份 systemd 单元的例子：中转站用单独的用户跑，数据库放 `/var/lib/push-relay`，Apple 密钥放 `/etc/push-relay/apns.p8`（属主是这个用户，权限 600）。

要放在反向代理（负责 HTTPS，例如 `https://push.example.org`）后面，中转站自己只监听本机；并把代理的地址配进 `PUSH_RELAY_TRUSTED_PROXIES`，不然所有请求都会算成代理一个来源地址，很快就被限速。

设计和来历：`.cowork/design/notifications.md` §3.2、§3.3。
