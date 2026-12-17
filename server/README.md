# Podpost 轻量服务端

一个 Node 24 进程提供 HTTP API、SSE、静态首页和私有附件下载。运行时只使用 Node 内置模块。每个实例使用一个独立的数据目录。

## Docker 部署

在仓库根目录运行。需要 Docker Engine 和 Compose v2。

```sh
docker compose up -d
curl -fsS http://localhost:8177/api/health
# {"ok":true,"api":2,"capabilities":{"dm":true,"cards":true,"attachments":true,"rooms":true,"botTriggers":true,"hiddenConversations":true,"selfCopy":true,"knowledge":false,"archives":false,"inviteRegister":true,"selfCopySplit":false}}
docker compose exec podpost node /app/server/index.js invite --note "新同事"
```

把 CLI 输出的一次性邀请码私下交给注册者。插件中填写服务的 HTTPS 基址，如 `https://podpost.example.com`。首次构建会下载 Node 基础镜像。容器以 `node` 用户运行，命名卷 `podpost-data` 挂载在 `/data`。

| 环境变量 | 用途 |
| --- | --- |
| `PORT` | HTTP 端口，默认 8177。Compose 将这个端口发布到宿主机。 |
| `DATA_DIR` | SQLite 和附件目录，本地默认当前目录下的 `./data`，Compose 使用 `/data`。 |
| `PUBLIC_URL` | 可选的外部服务地址，用于启动日志。API 和 SSE 使用相对路径。 |

宿主机运行 nginx 时，可把 Compose 的端口映射改成 `"127.0.0.1:${PORT:-8177}:${PORT:-8177}"`，只让反代访问该端口。

## 本地运行

```sh
export DATA_DIR="$HOME/.local/share/podpost"
node server/index.js
```

在另一个终端使用同一目录生成邀请码。

```sh
DATA_DIR="$HOME/.local/share/podpost" node server/index.js invite --note "新同事"
```

Node v24.14.0 的 `node:sqlite` 在默认参数下可用，此版本会输出 ExperimentalWarning 到 stderr。邀请码单独输出到 stdout。服务端、邀请 CLI 和集成测试均无需安装 npm 包。

## nginx 反向代理

在已配置域名和 TLS 证书的 HTTPS `server` 块中加入以下配置。客户端上传原始二进制分片。SSE 每 25 秒发送一次心跳。

```nginx
client_max_body_size 32m;

location / {
    proxy_pass http://127.0.0.1:8177;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-Proto $scheme;
    proxy_set_header Connection "";
    proxy_buffering off;
    proxy_read_timeout 90s;
}
```

## 插件接入

除 `GET /api/health`、`POST /api/register`、`POST /api/login` 外，API 请求均需携带 `Authorization: Bearer <token>`，包括 SSE 和下载。JSON 使用 UTF-8，失败响应包含 `error` 和 `message`。服务对密码、邀请码和令牌仅保存不可逆哈希，其中密码使用带盐的 scrypt。

| 请求 | 行为 |
| --- | --- |
| `POST /api/register` | 传入 `invite, username, password`。用户名为 3–32 位小写字母、数字、下划线或连字符。密码至少 8 个字符。 |
| `POST /api/login`、`POST /api/logout` | 登录返回 `{token,username}`。退出撤销当前令牌并关闭对应 SSE 连接。 |
| `GET /api/me` | 返回 `username, unread, peers, capabilities`。每个同事的 `at` 是最近往来时间，无消息时为 0。 |
| `POST /api/messages` | 传入客户端生成的 `id`、`to` 及 `text`、`card`、`files`。可选的 `origin:{agent,host,workspace?}` 用于展示，并随消息页和 `new_message` 返回。文本和序列化后的卡片分别限 64 KiB。同一发件人重传原 ID 和相同载荷时返回首次发送结果。更改收件人、消息类型、正文、卡片、来源或附件 ID 列表（含顺序）会返回 HTTP 409 `id_conflict`。 |
| `GET /api/messages?limit=50` | 按时间升序返回当前用户的消息。下一页传 `after=<上页 next>`，直到响应省略 `next`。游标应做 URL 编码。 |
| `GET /api/messages?inbox=open` | 按最新在前返回发给当前用户的未处理卡片。支持 `limit`（默认 20，上限 100）及 `after`。收件人看到的 `claim` 包含 `agent,host,expiresAt`，空闲或到期时为 `null`。 |
| `POST /api/messages/{id}/claim` | 收件人传入 `{agent,host}`，成功后返回 `{ok:true,claim:{agent,host,at,expiresAt}}` 并向发卡人推送 `working`。租约为 10 分钟，同一 agent 和 host 可续租。他人持有有效租约时返回 409 `claimed` 和当前租约；已处理返回 409 `already_handled`。 |
| `POST /api/messages/{id}/release` | 收件人传入 `{agent,host}`，仅在两者都匹配时释放租约。返回 `{ok:true}`，可重复调用。 |
| `POST /api/messages/{id}/read` | 将该线程中截至此消息的已收消息标为已读，更新后向对方推送 `read_receipt`。 |
| `POST /api/messages/{id}/handled` | 收卡人传入 `{"handled":true}` 或 `false`。启用后，收卡人的消息带 `handled.at`。 |
| `POST /api/status` | 收卡人传入 `cardId,state,at`，以及可选的 `agent,workspaceName,host,note`。备注最多 500 个 Unicode 字符。服务端填写 `by`，按客户端毫秒时间戳保留最新状态。发卡人通过 `remoteStatus` 和 `card_status` 获取状态及备注。 |
| `GET /api/stream` | DM 的 SSE 事件包括 `new_message`、`read_receipt` 和 `card_status`，`data` 为 JSON，`id` 为递增序号。首次连接从当前时刻开始，响应头 `X-Podpost-Event-ID` 给出本次连接的起始序号，即使首条事件前断线也可用于重连。读到事件后保存其 `id`，下次携带 `Last-Event-ID`，仅重放该用户在该序号之后的事件。 |

登录后从 `GET /api/me` 读取服务端能力。当前返回：

```json
{"dm":true,"cards":true,"attachments":true,"rooms":true,"botTriggers":true,"hiddenConversations":true,"selfCopy":true,"knowledge":false,"archives":false,"inviteRegister":true,"selfCopySplit":false}
```

API 2 通过 `GET/PUT /api/preferences/hidden` 按账号同步隐藏偏好。群聊、卡片线程、群附件权限、Bot 租约与 SSE 重放的请求及响应见 [Podpost 群聊协议](../docs/lite-rooms-protocol.md)。

领取、续租或释放成功时，收件账号的各个 SSE 连接都会收到 `card_status`，载荷为 `{cardId,message}`。其中 `message` 与收件人历史页格式一致，`claimVersion` 从首次变更的 1 开始递增；未变更的旧记录可省略该字段。冲突的领取和未持有租约的释放不会推进版本。

客户端首次同步可先建立 SSE，再分页拉消息，按消息 ID 合并。事件至少保留 7 天，长时间离线后可用消息页恢复已读与处理状态。每个视角下的 `threadId` 都是对方用户名；消息时间、处理时间和回执时间均为 Unix 毫秒。

### 附件先上传再绑定

1. 客户端生成独立的 `uploadId`。对 `POST /api/attachments/{uploadId}/parts/{n}` 发送原始字节。分片从 0 开始，每片 524288 字节，末片可短。相同分片可以重试。
2. 调用 `POST /api/attachments/commit`，传入 `{uploadId,name,size,mime}`（`mime` 须为小写 `type/subtype` 格式，不限类型），保存响应 `{id,name,size,mime}`。相同上传的 commit 可重试。单文件上限为 30,000,000 字节。空文件直接 commit。文件名扩展名 png/jpeg/jpg/gif/webp/svg/pdf/zip/txt/md/csv/json 映射为标准 MIME，其余为 `application/octet-stream`。
3. 发消息时传 `files:[{id}]`。服务端在一个事务中绑定上传者尚未绑定的附件、写消息和入队 SSE 事件。发送响应的 `attachments` 是完整元数据列表，消息页和 `new_message` 的 `attachments` 是 ID 列表。
4. `GET /api/attachments/{id}/info` 返回 `{name,size,mime}`，去掉 `/info` 下载文件。上传者始终可读，绑定后收件人也可读。其他账号返回 403。未绑定满 24 小时的附件、停止上传满 24 小时的分片在下次清理时删除。清理在启动时和每小时执行。

## 备份、恢复和升级

数据目录包含 `podpost.sqlite`、运行时的 WAL/SHM 文件及 `files/` 下的附件。备份时暂停写入，把整个目录作为一个快照保存。以下命令使用 Compose 自己的卷映射，适用于默认命名卷和自定义项目名。

```sh
docker compose stop podpost
docker compose run --rm -T --no-deps podpost tar -C /data -czf - . > podpost-backup.tar.gz
docker compose start podpost
```

恢复时，在新的项目目录使用相同的 Compose 文件和空数据卷。归档含私有消息和附件，保存时限制访问。

```sh
docker compose build
docker compose run --rm -T --no-deps podpost tar -C /data -xzf - < podpost-backup.tar.gz
docker compose up -d
curl -fsS http://localhost:8177/api/health
```

本地运行时先停止 Node 进程，再用 `tar -C "$DATA_DIR" -czf podpost-backup.tar.gz .` 备份。恢复到空目录后以该 `DATA_DIR` 启动。

升级前创建备份，切换到目标发布版本，在同一项目目录重建并启动。Compose 会继续挂载原卷。`docker compose down -v` 会删除数据卷。

```sh
docker compose up -d --build
docker compose ps
curl -fsS http://localhost:8177/api/health
```

## 验证

```sh
node --test server/
server/test/smoke.sh
```

集成测试使用临时 SQLite、真实文件和环回 HTTP，包括 SSE 重启重放、心跳以及注销断连。curl 验收脚本另起服务并调用邀请 CLI，注册两个独立账号、互发文本和卡片、上传并下载 1 MiB PNG、核对字节、标记已读和已处理、上报并回读状态。脚本使用 Bash、curl（支持 `--json`）、jq、Python 3 和 cmp。测试完成后清除临时目录。

验收脚本生成一张恰好占两个 512 KiB 分片的灰阶 PNG，检查接收方下载的文件恰好为 1 MiB，并用 `cmp -s` 确认其与原件逐字节一致。[smoke.sh](test/smoke.sh)

## 可选知识库

聊天、群组及 Bot 由本服务持久化。Hindsight 可独立部署，桌面端直接连接其知识库接口。[部署说明](../docs/self-hosting.md) · [Hindsight 配置](../docs/hindsight-integration.md)
