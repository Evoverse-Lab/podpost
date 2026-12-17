# Podpost 本机账号升级

桌面插件随 `Podpost-0.4.1.zip` 提供内置 MCP 和 CLI。同一系统用户下的 MCP 可以复用桌面端登录的 Podpost 账号。

## 安装

1. 解压 `Podpost-0.4.1.zip` 到单独的目录。在安装插件的 Orca 主机上运行 `orca plugin install "/实际路径/Podpost-0.4.1"`，按 Orca 显示的安装信息完成更新。若正在使用同 ID 的开发版，先在开发插件管理中卸载旧开发目录，再切换到新包，否则开发版会优先生效。保留原来的 Orca 用户资料。
2. 打开一次 Podpost 面板，让插件恢复原账号。已有账号无需重填 token。本机 MCP 注册和账号导出默认关闭；遇到文件权限问题，设置页会显示同步错误。
3. 安装 Node.js 20 或更新版本后，在设置 → MCP 核对实际路径，确认本次同步或开启自动同步以注册本机 Agent。重连 Agent，调用 `podpost_inbox` 核验账号。手动注册时将 `command` 设为 Node 的绝对路径，`args` 中填入展开后的 `~/.podpost/mcp/mcp.js` 绝对路径。
4. 在 MCP 设置页选择已配对的远端，点击「授权并同步」，核对目标主机和账号后确认。在远端重连 Agent 即可使用同一套工具。

在源码仓根目录运行 `node agent/bin/podpost.js whoami --json` 可查看选中的账号、端点和配置来源，`node agent/bin/podpost.js doctor --json` 可检查连接。日常使用也可直接运行插件安装的启动器 `node ~/.podpost/mcp/podpost.js doctor --json`。

## 配置与退出

- 插件通过自己的 Orca secrets 接口恢复 token，使用该会话的用户名和服务端点，仅在授权同步时把三者连同后端类型原子写入 `~/.podpost/plugin-account/account.json`。Windows 的同一路径位于 `%USERPROFILE%\.podpost\plugin-account\account.json`。其中有可使用的成员 token，请将目录保留在本机当前用户私有的位置。
- macOS 和 Linux 使用私有子目录和文件（0700 / 0600）。Windows 通过系统自带的 Windows PowerShell 和 NTFS DACL 设置当前用户 SID 的独占访问；无法确认所有者或权限时，插件报告同步错误。MCP 读取插件账号时也会检查权限。
- 已有 `PODPOST_*` 和手工 `~/.podpost/config.json` 按原优先级使用，非空的同名环境变量优先。显式 token 优先。从匹配的桌面账号读取 serverUrl、username 与 token。缺少显式 token 时，只有已有 backend、url、owner 选择器与插件账号一致或为空，才会整体采用插件账号。URL 按字符串完整匹配。agent、host、workspace 仍可独立配置。
- 关闭 Orca 保留本机账号。切换成员时在插件设置中登录新账号，开启自动同步后或重新确认单次同步后，下一次 MCP 调用使用新账号。正在执行的调用使用开始时的账号。设置中的「退出账号」清除插件登录及其 MCP 文件，手工配置继续生效。卸载前可在设置 → MCP 点击「卸载本机托管」清除托管注册、程序和账号。
- 每个系统用户有一份自动账号。多份 Orca 资料若共用同一主目录，也会共用这个文件。
