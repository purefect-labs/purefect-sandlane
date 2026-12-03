<!--
  Copyright © 2024-2026 杭州熵闪科技(Hangzhou Sunshine Technology Corporation). All rights reserved. https://www.purefect.cn
  SPDX-License-Identifier: Apache-2.0
  本机 Runner（sandlane-local-runner）：在所有者自己的 Mac 上用本机 CLI 执行其 Run。安装、配置、凭据与排查。
-->

# 本机 Runner（实验性，macOS）

`sandlane-local-runner` 在**所有者自己的 Mac** 上运行 Worker 的本机模式（`SANDLANE_SANDBOX=native`）：
控制面把 `placement: local` 的 Run 路由到这台机器，Runner 用本机已安装、已登录的 Codex 或 Claude Code
直接执行，沿用它们自己的模型账号、设置、Skill 与 MCP，在配置的工作目录里读写文件。

## 信任边界

**这不是沙箱。** CLI 以当前 macOS 用户身份运行，能访问该用户能访问的一切；本机属于所有者的信任域。

| 由谁负责 | 内容 |
|---|---|
| 所有者（本机 CLI 设置） | 模型与计费、联网与网页抓取、命令与文件权限、个人 MCP 与 Skill |
| 平台（执行令牌） | 平台数据与操作：只经 Run 的工具网关（`purefect-run`）以 Run 主体的权限调用 |
| local-runner（强制） | 只执行所有者本人的 Run；停用带个人平台令牌的 MCP；不把 Runner 凭据与控制面变量传给 CLI |

因此平台为 Run 冻结的联网策略、需确认接口与文件模式**不翻译**到本机 CLI：本机模式下这些由所有者的
CLI 设置决定。平台侧的保证是：Run 不能借所有者的个人平台令牌冒充其本人。

- 所有者绑定：平台按通道 `local.<所有者成员 ID>` 路由；本机在创建目录、启动 CLI 之前再核对租约的
  租户与 `owner_member_id`，不一致按 `sandbox_unavailable`（日志代码 `SANDBOX_OWNER_MISMATCH`）失败。
- 个人平台 MCP：`purefect`、`purefect-client` 每个 Run 都会停用（Codex `enabled=false`，
  Claude Code `--disallowedTools mcp__<name>`）；`disabled_mcp` 只能**追加**其他名字，不能移除这两个。
- 环境：CLI 收不到 `SANDLANE_*`、`PUREFECT_*` 变量；Runner 设备凭据只在钥匙串和本进程内存中。
- 工具网关只监听 `127.0.0.1`（HTTP），请求必须带本 Run 的能力令牌；Host 不是 `127.0.0.1` 的请求被拒绝。

## 安装

前提：macOS、Node.js 20+、已登录的 `codex` 或 `claude`、本机 purefect-client 目录。

```bash
npm install -g @purefect/sandlane        # 或在仓库中 npm run build 后用 npm run local-runner --
sandlane-local-runner credential init --client-id local.<你的标识>
```

`credential init` 生成 32 字节随机凭据存入钥匙串（服务 `sandlane-local-runner`），打印 `token_sha256`。
在平台「Runner 管理」登记：客户端标识、该哈希、租户 ID、通道 `local.<你的成员 ID>`，然后启用。

写配置 `~/.sandlane/local-runner.json`（权限 0600，示例见 [examples/local-runner.json](../examples/local-runner.json)）：

| 键 | 必填 | 说明 |
|---|---|---|
| `client_id` | 是 | 登记的客户端标识 |
| `engine_origin` | 是 | 控制面地址，仅 https |
| `control_site` / `control_tenant` | 是 | 控制面站点与租户编码 |
| `owner` | 是 | `{ "tenant_id", "member_id" }`：本机所有者 |
| `lanes` | 是 | 登记的通道，通常为 `["local.<成员 ID>"]` |
| `client_module` | 是 | purefect-client 的 `lib/purefect_client.js` 绝对路径 |
| `codex` / `claude_code` | 至少一个 | CLI 绝对路径 |
| `workdir` | 否 | 工作根目录，默认 `~/SandLane/work`；Run 在 `<workdir>/<租户>/<成员>` 执行，同一目录同时只跑一个 Run，跨会话保留文件 |
| `disabled_mcp` | 否 | 追加停用的个人 MCP 名称 |
| `codex_sandbox` | 否 | Codex 线程沙箱，默认 `workspace-write` |
| `tool_port` / `status_port` | 否 | 回环端口（≥1024），默认工具网关 19446；配置 `status_port` 才开启状态面板 |
| `concurrency` | 否 | 1–4，默认 1 |

在平台把执行档案设为 `placement: local`（见平台文档），并让所有者的“我的助理”选用该档案。

```bash
sandlane-local-runner run          # 前台试运行，Ctrl-C 停止
sandlane-local-runner install      # launchd 开机自启（KeepAlive），日志 ~/.sandlane/logs/local-runner.log
sandlane-local-runner status       # launchd 状态与最近日志
sandlane-local-runner uninstall    # 停止并移除 launchd 任务（凭据与配置保留）
```

凭据轮换：`credential init --rotate` 后把新哈希登记为“轮换中的新凭据”，确认新凭据生效再删旧哈希。
吊销：平台停用 Runner 后 10 秒内认证失败；本机 `security delete-generic-password -s sandlane-local-runner -a <client_id>`。

## 排查

| 现象 | 原因与处理 |
|---|---|
| 启动报 `Invalid local-runner setting: <键>` | 按上表修正该键；配置文件须为本人所有、0600、非符号链接 |
| 日志 `CLAIM_RETRY` | 控制面不可达或凭据未登记/未启用；`credential hash` 与平台登记比对 |
| Run 失败 `model_service_unsupported` | 该 Run 不是 `placement: local`（或普通 Worker 领到了本机 Run）：检查执行档案与通道登记 |
| 日志 `SANDBOX_UNAVAILABLE` + `SANDBOX_OWNER_MISMATCH` | Run 不属于本机所有者：检查 `owner` 与通道 |
| 带会话文件的 Run 失败 `input_files_unavailable` | 本机模式暂不暂存会话文件 |
| CLI 无法启动 | 用配置中的绝对路径手动运行 CLI，确认已登录；launchd 的 PATH 来自 `install` 时的环境 |

## 已知限制

- 仅 macOS；Runner 进程被强制结束时，CLI 子进程不会随之退出（其平台工具随网关消失而失效）。
- 用量统计、联网策略与平台预算不适用于本机模型。
- 会话文件不暂存到本机。
