# 内置 MCP 安装与远端同步契约

此契约描述 Podpost 插件 Worker、设置页和发行包的接口。桌面插件与内置 MCP/CLI 的版本均为 `0.4.1`。

## 发行文件与原子安装

插件发行包 `Podpost-0.4.1.zip` 从仓库的 `agent/` 目录复制以下 13 个运行文件。本机与授权远端从同一个 ZIP 安装这套文件。

```text
README.md
bin/podpost.js
lib/actions.js
lib/args.js
lib/cli.js
lib/config.js
lib/errors.js
lib/lite.js
lib/plugin-account.js
lib/release-manifest.js
lib/rooms.js
mcp.js
package.json
```

所有条目必须是普通文件。构建和释放时校验清单及完整性，拒绝路径穿越、符号链接和清单外条目。`agent/test/`、依赖安装目录、运行数据和凭据不进入发行包。插件 ZIP 顶层的 LICENSE 和 NOTICE 随运行文件一起逐字节核验。两个法务文件单独列入插件清单。新增运行文件需同步更新白名单及发行校验。

本机和已授权远端按同一布局安装，其中 `~` 解析为目标系统用户的家目录：

```text
~/.podpost/mcp/mcp.js
~/.podpost/mcp/current.json
~/.podpost/mcp/releases/<version>-<digest>/
  version.json
  package.json
  mcp.js
  bin/podpost.js
  lib/...
  README.md
```

- 固定启动器为 `~/.podpost/mcp/mcp.js`。Agent/Bot 注册使用 Node 绝对路径和目标主机上启动器的绝对路径。启动器读取一次 `current.json`，在该版本目录启动对应的 stdio `mcp.js`。stdout 保留给 MCP 协议。
- 按每个 payload 文件的原始字节计算摘要，表示为 64 个小写十六进制字符。按白名单中相对路径的 ASCII 顺序生成清单，每行格式为 `<文件摘要><两个空格><相对路径><LF>`，路径分隔符为 `/`。对清单的 UTF-8 字节计算摘要，结果为目录名中的 `digest`。打包器与启动器共用[摘要实现](../agent/lib/release-manifest.js)。生成的 `version.json`、`current.json` 和固定启动器不参与 payload 摘要。
- `version.json` 为 `{ "version": "0.4.1", "digest": "<清单摘要>", "files": { "<相对路径>": "<文件摘要>" } }`。`current.json` 为 `{ "version": "0.4.1", "digest": "<清单摘要>" }`。启动器以这两个字段还原单个版本目录，加载前核对元数据及目标路径边界。
- 在同一文件系统的私有 staging 目录完整验证 payload，提交版本目录后再用同目录临时文件原子替换 `current.json`。相同版本及摘要已激活且文件完整时跳过重复写盘。升级后新进程读取新版本，已运行的 MCP 需由客户端重连或重启。保留已运行实例可能引用的旧版本。
- 成员账号保存在现有 `~/.podpost/plugin-account/account.json`，使用现有 `PluginAccount` 的原子写入与权限校验。macOS/Linux 上账号目录为 `0700`，文件为 `0600`。账号不在 payload 或版本目录内。

打包命令检查 `orca-plugin.json.version === agent/package.json.version`，生成一个插件 ZIP。校验时从 ZIP 解包并运行 Orca validate/check，启动解包后的 CLI 并通过 stdio 握手核对 11 个 MCP 工具。

## 状态与 JSON 规则

字段类型以 [src/protocol.ts](../src/protocol.ts) 为准。所有传输值均为 plain JSON。未知可选字段省略，数组为空时发 `[]`。无安装版本时省略 `installedVersion`。状态、错误和手工提示可以显示公开的路径、版本和目标名，凭据、私钥、原始 CLI 输出及内部授权记录都留在 Worker 内。

- `McpState` 是设置页完整快照。始终含本机目标，`environmentId` 为 `local`、`isLocal` 为 `true`。`launcherPath` 始终为本机固定启动器的绝对路径，即使尚未安装。远端目标用 Orca 配对环境的稳定 ID 作为 `environmentId`，保留待清理的目标直到完成清理。`localAuto` 与本机目标的 `auto` 一致。
- `McpTargetStatus.state` 为 `ready`、`needs_node`（缺少可用 Node）、`needs_link`（缺少可用绑定）、`needs_consent`（须授权）、`offline`、`busy` 或 `partial`（部分步骤失败）。`installedVersion` 对应当前激活的 payload，`bundledVersion` 对应插件当前随附的 payload。`restartHint` 用于提醒已运行的客户端重连。账号状态独立显示 `absent`、`synced`、`pending_clear` 或 `unknown`。`synced` 表示已确认写入当前授权账号，`pending_clear` 表示清理仍待确认。
- `McpEntryStatus` 的 Agent `id` 使用 Orca Agent ID，Bot `id` 使用同目标的精确 Bot 名称，与 `mcp.toggleBot.botName` 一致。按 `(environmentId, kind, id)` 区分条目。`managed` 表示 Worker 确认属于 Podpost 管理，`existing` 表示已配置的外部条目，`inherited` 表示 Bot 继承的工具，`manual` 表示展示手工设置，`conflict` 表示配置冲突，`failed` 表示操作失败。`managedByPodpost` 表示可核验的所有权。`canToggle: true` 才显示 Bot 控件，继承和外部配置无需重复添加，也不随 Podpost 删除。

所有已配对环境都出现在首次状态快照中。远端目标可附 `sshAlias` 建议值与 Orca 报告的可选 `connected`，未授权时仍显示 `needs_consent` 和 `auto: false`。`connected` 表示匹配的 Orca SSH 目标连接状态，预览时仍单独验证用户选用的 OpenSSH 别名。远端请求可接受配对环境的稳定 ID 或唯一名称，回执使用稳定 ID。

`account === 'pending_clear'` 时，可选的 `pendingClearMode` 表示已记录的清理意图。值为 `account` 时仅重试清除分发账号，值为 `remove` 时重试完整移除。字段缺失时由 Worker 读取已记录的意图。

`McpEntryStatus` 复用 `detail?: string` 给出已过滤的诊断，可选 `configPath?: string` 显示实际生效的配置文件或目录路径。可选 `errorKind` 取值为 `dir_missing`（目录缺失）、`config_corrupt`（配置损坏）、`cli_failed`（命令失败）、`conflict`（注册或配置冲突）或 `other`。路径和诊断仅传公开信息。

## Panel IPC

| 请求 | 输入 | 返回与行为 |
| --- | --- | --- |
| `mcp.status` | `{ refresh?: boolean }` | `McpState`。默认读快照，主动刷新时只读探测、重新投影状态。 |
| `mcp.localPreview` | `{ mode }` | 只读预览运行时目录、账号文件和已检测到的 Agent 配置路径，发放与模式、会话绑定的短时一次性 consentId。 |
| `mcp.syncLocal` | `{ consentId }` | 用户确认后，仅按 once 预览的范围执行一次同步。 |
| `mcp.setAutoInstall` | `{ enabled, consentId? }` | 默认关闭。开启需 auto 预览的 consentId，授权的配置路径跨重启保留。旧版默认开启的状态不会迁移。 |
| `mcp.uninstallLocal` | 无参数 | `McpState`。关闭本机自动安装，清除本机托管注册、payload 和插件生成的 MCP 账号文件。显式重新同步或开启自动安装时可恢复。 |
| `mcp.remotePreview` | `{ environmentId: string; sshAlias?: string; mode: 'once' \| 'auto' }` | `McpRemotePreview`。只读识别主机与系统用户、列出拟注册和手工 Agent、显示是否会同步账号，并发放短时一次性 `consentId`。两组 Agent 数组使用 Orca Agent ID。 |
| `mcp.syncRemote` | `{ environmentId: string; sshAlias?: string; consentId: string }` | `McpState`。消耗对应 `once` 预览，执行一次远端同步。 |
| `mcp.setRemoteAuto` | `{ environmentId: string; enabled: boolean; sshAlias?: string; consentId?: string }` | `McpState`。开启时必须提交 `auto` 预览的 `consentId`，保存授权并进行初次同步。关闭时停止自动同步并清除已分发的账号，离线则记待清理。 |
| `mcp.removeRemote` | `{ environmentId: string }` | `McpState`。撤销该目标自动授权，优先清除分发账号，并移除本功能管理的注册与程序。离线清理在重连后优先重试。 |
| `mcp.retryRemoteClear` | `{ environmentId: string }` | `McpState`。重试目标已记录的清理意图。仅清账号的请求保留原有注册和程序。没有待办清理时返回当前状态。 |
| `mcp.toggleBot` | `{ environmentId: string; botName: string; enabled: boolean }` | `McpState`。由用户明确为某 Bot 添加或移除自有 Podpost 工具，基于该目标已验证的安装与绑定执行；动作不下发成员账号或修改自动授权。先核对已有/继承工具，移除时核对所有权。 |

`mcp.changed` 发完整 `McpState`，供设置页更新后台同步进度、版本、账号清理与错误状态。初次打开设置页用 `mcp.status` 取得快照。可恢复的目标问题以状态和已过滤的错误反馈，参数或授权不合法时拒绝请求。本地写入请求需要此次预览的授权码。

## 远端授权与清理

远端默认关闭。预览绑定发起账号、环境 ID、SSH target ID/generation、SSH alias、预期系统用户、具体模式和操作范围。Worker 消费 `consentId` 时核对绑定。用户改选目标、账号切换、配对或 SSH 绑定变化时重新预览。可用已授权的 OpenSSH 通道通过非交互 stdin 同步 payload 和凭据。程序与账号分别发送，凭据只进入私有账号文件。缺少安全通道时保留手工路径并报告状态。

按目标串行协调同步和清理。退出或切换 Podpost 账号时清除已分发的旧账号，离线目标以 `pending_clear` 保留清理记录。清理在新同步前处理。换账号须重新授权新账号的下发。同名外部注册及用户后续改动的数据由所有权校验保护。正式卸载插件前先使用本机卸载与远端移除入口确认清理完成。

## 0.3.1 房间摘要兼容字段

`Room.hasCards?: boolean` 标识房间是否含任意卡片，包括个人已处理或全群已结单的卡片。字段缺失表示摘要未提供该信息，`false` 表示房间不含卡片。`hasPendingCard` 继续表示待处理卡片状态。
