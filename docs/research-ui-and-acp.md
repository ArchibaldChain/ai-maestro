# 调研：复用开源 UI 与 ACP（Agent Client Protocol）作为 adapter 层

> 状态：只读调研（2026-11-29）。没有 clone、安装或运行任何第三方代码；只读了 README / 官方文档 / GitHub 上的源码文件。本文不改 design.md，结论由用户决定是否并入。
> **更新（2026-11-30，三十）**：五个遗漏功能里的**图片输入已实现并验证**（实验 1 与实验 4 已做，结果见 m0-results.md R：Claude 的 `image` 块与 Codex 的 `localImage` 都可用，Codex chat 沙箱不挡 `localImage`，data URL 会回显进 raw 日志所以用路径）；其余四项（@ 提及、斜杠命令、语音、外部 MCP）仍按本文原状，未做。
> **更新（2026-11-30，四十）**：本文建议的选项 (4)（自己的 UI + 现有 adapter 为主，ACP 只作可选的第三种 agent adapter）已由用户采纳，并入 design.md §12 “待定设计笔记” (b) 与 §13.2；`@` 提及、斜杠命令、语音、外部 MCP 的后续安排见 design.md §11 “下一步”与 §12 (a)(c)。本文内容不变。
> 标注：**DOCUMENTED** = 官方文档或 README（附 URL）；**READ-IN-SOURCE** = 读了对方源码文件（附文件 URL，读的是 2026-11-29 的 `main`）；**INFERRED** = 推断；**NOT VERIFIED** = 没查到或没测。我们自己的事实引用 `docs/m0-results.md` 的节号（OBSERVED）。
> 读源码用的是抓取工具给出的摘要，不是逐行审计；标 READ-IN-SOURCE 的结论可信度高于 INFERRED，但仍不能替代安全审计。

## 0. 总结

**一句话**：没有哪个开源项目能在不破坏我们安全模型的前提下直接拿来用；用户想要的五个功能，CLI 原生通道（`claude -p` stream-json、`codex app-server`）大多**已经支持或几乎支持**，真正缺的是 UI 与 daemon 的胶水，每项工作量 S–M。ACP 不会“免费”带来这些功能（它只是把同样的能力换一种 JSON 写法转一遍，而且多一层快速变化的 adapter），还会丢掉我们审批策略依赖的几个字段。建议：**保留自己的 UI 与现有 adapter（选项 1/4 的混合）**，原生实现这五项，ACP 只作为将来接入第三种 agent 的可选 adapter（§13.2 不变）。

| 功能 / 需求 | (i) 我们现在的 CLI 原生通道 | (ii) ACP 能否给 | (iii) 可借鉴的开源实现 | (iv) 自己做的工作量 |
|---|---|---|---|---|
| 图片输入 | Claude：stream-json user message 可带 base64 `image` 块（SDK 文档有示例，SDK 就是给 CLI 喂 stream-json；对 `claude -p` 直连 INFERRED，需实验 1）；Codex：`turn/start` 输入项 `image{url}` / `localImage{path}`（DOCUMENTED） | 能：`image` 内容块（需 `promptCapabilities.image`）；claude-agent-acp 宣告支持 | CloudCLI（AGPL，只能看思路）；claude-agent-acp 的转换逻辑（Apache-2.0） | **S–M** |
| @ 文件提及 | 选文件是 UI 的事；Claude `-p` 模式下 `@path` 会不会展开 **NOT VERIFIED**（实验 2）；Codex 有 `mention{name,path}` 输入项与 `fuzzyFileSearch`（DOCUMENTED，experimental） | 部分：`resource_link` / `resource`（内嵌内容）；claude-agent-acp 把 `resource_link` 转成 `[@name](uri)` 文本、把内嵌内容包进 `<context>`（READ-IN-SOURCE） | CloudCLI 的做法很简单（拉文件树、前端过滤、插入路径） | **S–M**；**chat 不能用**（chat 设计上看不到项目代码，§5.5） |
| 斜杠命令 | Claude：init 的 `slash_commands`（SDK 文档）+ 我们已见过 `system/commands_changed{commands}`（m0 B.1）；发 `/name args` 文本即可派发（DOCUMENTED）；Codex：`skills/list` + `skill` 输入项（DOCUMENTED），其余内建命令 NOT VERIFIED | 能：`available_commands_update` 宣告，`/name` 作为普通文本发送；但具体有哪些命令取决于 adapter | claude-agent-acp 的“无头模式不可用命令”过滤表（Apache-2.0） | **S–M**；有安全问题要先验证（skill 的 `!command` 与 `allowed-tools`，实验 3） |
| 语音输入 | CLI 不管（Claude 的语音是 TUI 功能，NOT VERIFIED 是否可无头用） | 只有 `audio` 内容块（需 `promptCapabilities.audio`）；claude-agent-acp **不支持** audio（READ-IN-SOURCE） | CloudCLI：后端代理一个 OpenAI 兼容 `/audio/transcriptions` | **S**（手机/Mac 系统键盘听写：零代码；Web Speech API：S，需 HTTPS）；**M**（自托管 Whisper） |
| 外部 MCP connector | Claude：我们故意 `--strict-mcp-config`（不加载用户 194 个工具，§6.1）；加 per-project server 只需写进我们生成的 `--mcp-config`；Codex worker 已经加载用户 MCP（§6.7） | 能：`session/new.mcpServers`（stdio 必选；http/sse 可选）；但 adapter 是否**同时**加载用户自己的 MCP 配置 NOT VERIFIED | CloudCLI 的 MCP 管理 UI（读写 `~/.claude.json`，与我们“strict + daemon 管理”方向相反） | **M**（配置 UI + 审批 + MCP 在沙箱外运行的风险说明） |
| 硬工具 profile（`--tools`） | 有，OBSERVED（m0 J.1） | ACP 本身没有；claude-agent-acp 经私有 `_meta.claudeCode.options.tools` 透传（READ-IN-SOURCE）；codex-acp 可选 permission profile（DOCUMENTED） | — | 已有 |
| 每次审批走我们的策略 | 有：`can_use_tool` 带 `input`、`blocked_path`、`decision_reason`、`agent_id`，可回 `updatedInput`（m0 J.1/J.2） | 部分：`session/request_permission` 只能选 adapter 给的选项，**不能改 input**（DOCUMENTED）；`blocked_path` / `decision_reason` / `agent_id` 不在协议里 | — | 已有 |
| env 白名单 | 有（m0 L.1） | 我们照样控制 adapter 进程的 env（INFERRED） | — | 已有 |
| 订阅登录 | 有（`apiKeySource:"none"`，m0 L.1） | claude-agent-acp 运行未修改的 `claude` 并用 Anthropic 自己的登录流程（READ-IN-SOURCE）；codex-acp 支持 ChatGPT 登录（DOCUMENTED） | — | 已有 |
| resume | 有（`--resume`、`thread/resume`） | `session/load`（v1，回放历史）/ `session/resume`；v2 删 `load` | — | 已有 |
| subagent 归属 | 有（`agent_id`、`parent_tool_use_id`、子 `threadId`） | 有 “subagent sessions” 更新与工具内容 `session{sessionId}`（DOCUMENTED）；审批请求能否归属到 subagent NOT VERIFIED | — | 已有 |
| plan / todo 事件 | 有原始事件（m0 K.3/K.4），归一化未做（§6.9） | 有 `plan`（v1）/ `plan_update`（v2） | ACP 的 plan 结构可作我们归一化 schema 的参考 | **S** |

许可风险一览：CloudCLI = **AGPL-3.0-or-later + 第 7 条附加条款**（署名、不得用其名称背书、不授予商标）——拷代码就让 maestro-ai 成为 AGPL 衍生作品；Happy = MIT；vibe-kanban、claude-agent-acp、codex-acp = Apache-2.0；Crystal、sugyan/claude-code-webui、opencode = MIT。

---

## A. CloudCLI（原 claudecodeui，`siteboon/claudecodeui`）

**许可**
- `LICENSE` 是 AGPL-3.0-or-later，文末追加了 Section 7 附加条款：衍生作品须保留明显署名 “CloudCLI UI (https://github.com/siteboon/claudecodeui)”、改版须标明不是原版、不得用 “Siteboon”/“CloudCLI” 背书、不授予商标权（READ-IN-SOURCE：[LICENSE](https://raw.githubusercontent.com/siteboon/claudecodeui/main/LICENSE)）。
- 历史：commit `004135ef`（2026-03-28）之前 Siteboon 自己的贡献原为 GPL-3.0，已改授 AGPL；其他作者更早的贡献仍是 GPL-3.0，经 GPL-3.0 第 13 条并入（READ-IN-SOURCE：[NOTICE](https://raw.githubusercontent.com/siteboon/claudecodeui/main/NOTICE)、LICENSE）。所以想要的代码（composer、hooks、server modules）都在 AGPL 之下。
- open core：有托管的 “CloudCLI Cloud”（README 写起价 €7/月）、团队共享、桌面 companion app（DOCUMENTED：[README](https://github.com/siteboon/claudecodeui)）。仓库里有 platform mode 分支逻辑：WebSocket 认证在 platform mode 下不校验 token（DOCUMENTED：[websocket README](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/websocket/README.md)）。托管版有哪些代码不在仓库里 NOT VERIFIED。
- 对我们的含义（INFERRED，非法律意见）：只自己用、不分发时 AGPL 的实际义务很小；但 maestro-ai 若拷入其代码就整体变为 AGPL 衍生作品，以后开源/分享须用 AGPL 并附其署名。只“看思路、自己重写”不受影响。

**架构**（READ-IN-SOURCE，除另注）
- 前端：React + Vite + Tailwind + CodeMirror（DOCUMENTED README）；后端 Node（≥22）Express + `ws`，端口 3001，`.env.example` 默认 **`HOST=0.0.0.0`**（[.env.example](https://raw.githubusercontent.com/siteboon/claudecodeui/main/.env.example)）。
- provider 模块化：`server/modules/providers/list/{claude,codex,cursor,opencode}/*`，每个 provider 有 auth / mcp / models / runtime / sessions / skills 等子模块（[git tree](https://api.github.com/repos/siteboon/claudecodeui/git/trees/main?recursive=1)）。
- **Claude**：用 `@anthropic-ai/claude-agent-sdk` 的 `query()`，由 SDK 拉起 CLI（`pathToClaudeCodeExecutable`）；不是自己拼 CLI 参数（[claude-runtime.provider.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/providers/list/claude/claude-runtime.provider.ts)）。
- **Codex**：主路径用 `@openai/codex-sdk`（`new Codex()`、`startThread`/`resumeThread`、`runStreamed`）；`codex app-server` 只用于 side question 的临时 fork（[codex-runtime.provider.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/providers/list/codex/codex-runtime.provider.ts)）。SDK 走 exec 模式是 INFERRED（错误文本 “Codex Exec exited…”）。
- WebSocket：`/ws`（聊天）、`/shell`（PTY 终端）、`/plugin-ws/:pluginName`（插件代理）；客户端消息 `chat.send` / `chat.edit-send` / `chat.steer` / `chat.abort` / `chat.stop-task` / `chat.subscribe`（按 `lastSeq` 重放）/ `chat.permission-response`；服务端帧统一 `kind` 信封，每个事件有单调 `seq`，每轮以一个 `complete` 结束（DOCUMENTED：websocket README）。设计上与我们的 SSE + `seq` 重放很像。
- UI 认证：单用户用户名/密码（第一个注册的人即管理员），token 走 `?token` 或 `Authorization` 头（[auth.service.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/auth/auth.service.ts)、websocket README）；哈希算法与 JWT 有效期在注入的依赖里，NOT VERIFIED。

**权限与审批（重点）**
- Claude 的 `permissionMode`：默认不设（沿用用户 settings 里的 `permissionDefaultMode`）；`toolsSettings.skipPermissions` 为真且非 plan 时设 **`bypassPermissions`**；`allowedTools` / `disallowedTools` 来自 `toolsSettings`，支持 `Bash(prefix:*)`；“记住”决定会把工具加进 `allowedTools`（READ-IN-SOURCE：claude-runtime.provider.ts）。README 称默认所有工具关闭、需手动在 Tools Settings 打开（DOCUMENTED）；`skipPermissions` 的默认值在前端存储里，NOT VERIFIED。
- `canUseTool` 经 WebSocket 发 `permission_request` 给 UI，**默认 55 秒超时后自动 deny**（`CLAUDE_TOOL_APPROVAL_TIMEOUT_MS`），回复后广播 `permission_resolved`；回 allow 时可带 `updatedInput`（READ-IN-SOURCE）。
- **权限设置由浏览器每次请求携带**：`chat.send` 的 `data.options` 原样展开进 runtime options，服务端不校验，且客户端给的 `cwd` 优先于 DB 里的项目路径（READ-IN-SOURCE：[chat-websocket.service.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/websocket/services/chat-websocket.service.ts)）。也就是说任何拿到 UI token 的客户端都能要求 `bypassPermissions` 或任意 cwd——与我们“profile 由 daemon 决定”的原则相反。
- Codex 映射：`default` → `workspace-write` + `on-request`；`acceptEdits` → `workspace-write` + `never`；`bypassPermissions` → **`danger-full-access` + `never`**；该文件里**没有**把 Codex 审批请求转给 UI 的代码，注释说 exec 不能交互批准（READ-IN-SOURCE：codex-runtime.provider.ts）。
- env：`buildClaudeSdkEnv` 以**整个 `process.env`** 为底再加 `CLAUDE_CODE_ENTRYPOINT=claudecodeui` 等（READ-IN-SOURCE）——正是我们 m0 J.1 里观察到会改变 CLI 行为的那类泄漏。
- MCP：从 `~/.claude.json` 读全局 `mcpServers` 并合并项目级，传给 SDK；`settingSources: ['project','user','local']`（READ-IN-SOURCE）。即用户所有 MCP、hooks、settings 都生效。

**功能实现**（READ-IN-SOURCE）
- @ 文件：[useFileMentions.tsx](https://raw.githubusercontent.com/siteboon/claudecodeui/main/src/modules/chat/hooks/useFileMentions.tsx) 从后端拉项目文件树，前端大小写不敏感过滤、取前 10 个，选中后把 `@query` 替换成**不带 @ 的相对路径**加空格；不读文件内容。纯 React hook，耦合小。
- 斜杠命令：[useSlashCommands.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/src/modules/chat/hooks/useSlashCommands.ts) + [commands.routes.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/commands/commands.routes.ts)：内建 `/help` `/models` `/cost` `/status` `/memory` `/clear` `/config` 是**服务端模拟**的；自定义命令扫描 `.claude/commands` 与 `~/.claude/commands`，服务端只做 `$ARGUMENTS`/`$1` 替换，**不展开 `@file`、不执行 `!bash`**（只设标志）；skill 命令作为文本插入 prompt。也就是说它没有用 CLI 自己的命令系统，而是部分重造。
- 图片：上传到 `~/.cloudcli/assets`，Claude 侧转成 base64 `image` 块，Codex 侧按本地路径作为结构化输入项；非图片文件以标签形式附在 prompt 文本后（READ-IN-SOURCE：两个 runtime provider）。
- 语音：[voice.service.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/voice/voice.service.ts) 代理到可配置的 OpenAI 兼容 `${baseUrl}/audio/transcriptions`（STT）与 `/audio/speech`（TTS），可指向本地服务器，可带 Bearer key；前端 `VoiceInputButton.tsx`、`useVoiceInput.ts`。
- MCP 管理：`src/modules/mcp/*` UI + 各 provider 的 `*-mcp.provider.ts`（读写各 CLI 的原生配置）。
- 会话列表/resume：从 CLI 原生目录同步（`*-session-synchronizer.provider.ts`、`sessions-watcher.service.ts`），自有 DB 存映射；Claude 用 `resume` + `resumeSessionAt`（READ-IN-SOURCE）。

**前后端耦合**（INFERRED，根据目录与 WebSocket README）：前端依赖大量 REST（projects、file-tree、commands、providers、mcp、auth、assets、git、plugins…）和 `/ws` 的 `kind` 信封。让它对接我们的 daemon 需要实现其整套 REST + WS 契约，等于为一个 AGPL 前端写兼容层；更现实的是整体 fork。单个 hook（如 `useFileMentions`）耦合小，但受 AGPL 约束。

**维护**：约 940 commits、14.8k stars、173 open issues（DOCUMENTED README 页面）；最近 release `v1.37.11`（2026-11-27）、`v1.37.10`（2026-11-25）（[releases API](https://api.github.com/repos/siteboon/claudecodeui/releases?per_page=5)）。很活跃，也意味着 fork 后跟进成本高。

**fork 时必须审计/替换的后端部分**（INFERRED）：每请求由客户端决定 permission mode 与 cwd；`bypassPermissions` / `danger-full-access` 路径；整个 `process.env` 透传；`settingSources` 全开 + 读用户 MCP；默认绑 `0.0.0.0`；55 秒自动 deny（手机上不实用）；Codex 走 exec 无审批；`/shell` PTY 终端（等于远程 shell）；插件系统（任意 git 仓库的 Node 后端）；服务端模拟的斜杠命令；还有我们没有的 session 树、MCP 工具、tiered policy、worktree——全都要重写进去。

## B. Happy 与其他候选

**Happy（`slopus/happy`）**
- 许可 MIT（DOCUMENTED：[README](https://github.com/slopus/happy)）。monorepo：`happy-cli`（`happy claude` / `happy codex`）、`happy-server`（加密同步 relay）、`happy-push-server`、原生 iOS/Android、web/desktop app。
- 跑法：Claude 用 Agent SDK 的 `query()`（[claudeRemote.ts](https://raw.githubusercontent.com/slopus/happy/main/packages/happy-cli/src/claude/claudeRemote.ts)、[sdk/query.ts](https://raw.githubusercontent.com/slopus/happy/main/packages/happy-cli/src/claude/sdk/query.ts)），子进程 env = **全部 `process.env`**（只跳过非字符串值）；权限模式 8 种，`yolo` → `bypassPermissions`，`safe-yolo` / `read-only` 都映射到 `default`（即 “read-only” 并不只读），sandbox 模式强制 `bypassPermissions`，命令行 `--dangerously-skip-permissions` 也会强制 bypass（READ-IN-SOURCE：[permissionMode.ts](https://raw.githubusercontent.com/slopus/happy/main/packages/happy-cli/src/claude/utils/permissionMode.ts)）。`canCallTool` 转给手机端。
- Codex：从 `codex mcp-server` 迁到 `codex app-server --listen stdio://`，审批决定映射为 `accept`/`decline`/`cancel`（DOCUMENTED：[codex-app-server-migration.md](https://raw.githubusercontent.com/slopus/happy/main/docs/plans/codex-app-server-migration.md)）。
- E2E：客户端加密，服务器只存不透明 blob；旧格式 NaCl secretbox，新格式 AES-256-GCM per-session/machine data key，用 `tweetnacl.box` 包裹；服务器仍能看到 id、时间戳、KV key 等元数据；GitHub/厂商 token 由服务器用自己的密钥加密，不是 E2E（DOCUMENTED：[encryption.md](https://raw.githubusercontent.com/slopus/happy/main/docs/encryption.md)）。
- 能否用我们的 daemon 驱动它的客户端：客户端连 happy-server（Socket.IO + 加密），由 happy-cli 作为 “machine” 上报 session（DOCUMENTED：[cli-architecture.md](https://raw.githubusercontent.com/slopus/happy/main/docs/cli-architecture.md)）。理论上 daemon 可以实现 machine 端协议与加密（MIT，许可上可行），但要接受 relay 架构、对方的 session 模型（没有我们的树/策略卡片），工作量 L（INFERRED）。注意 machine 端还暴露 `bash`、文件读写、`ripgrep` 等 RPC 给远端（DOCUMENTED cli-architecture.md）。
- 对我们：MIT 让“借代码”可行，但 UI 是 React Native / 原生，与我们的纯 JS 前端不兼容；relay 对 Tailscale 直连场景是多余的。

**vibe-kanban（`BloopAI/vibe-kanban`）**：Apache-2.0；Rust 后端 + web 前端的看板式多 agent 工具，每个 workspace 一个 git worktree（DOCUMENTED [README](https://github.com/BloopAI/vibe-kanban)）。**README 开头写正在 sunsetting**。Claude 用 `npx -y @anthropic-ai/claude-code@latest -p … --output-format=stream-json --input-format=stream-json`；只有开 `plan` 或 `approvals` 时才加 `--permission-prompt-tool=stdio`，**两者都不开时启动后 `set_permission_mode(BypassPermissions)`**；approvals 模式下 Read/Glob/Grep/Task 等自动放行（READ-IN-SOURCE：[claude.rs](https://raw.githubusercontent.com/BloopAI/vibe-kanban/main/crates/executors/src/executors/claude.rs)）。Codex 用 `npx -y @openai/codex@0.132.0 app-server`，默认 `workspace-write` + `on-request`，UI 的 Auto 预设 = `never`（READ-IN-SOURCE：[codex.rs](https://raw.githubusercontent.com/BloopAI/vibe-kanban/main/crates/executors/src/executors/codex.rs)）。可借鉴：stream-json / app-server 解析（Apache 许可友好）；不可直接用（停止维护、看板是我们的非目标、每次 `npx @latest`）。

**Crystal（`stravu/crystal`）**：MIT；桌面应用，Claude Code + Codex 多 session 跑在并行 worktree；**2026-02 已弃用，由 Nimbalyst 取代**（DOCUMENTED [README](https://github.com/stravu/crystal)）。运行参数 NOT VERIFIED。不建议复用。

**claude-code-webui（`sugyan/claude-code-webui`）**：MIT；Deno/Node + Vite 的单 Claude web UI，有 plan/normal 切换与权限对话框，默认绑 127.0.0.1、无内置认证，不支持 Codex；**2026-05-29 已归档**（DOCUMENTED [README](https://github.com/sugyan/claude-code-webui)）。不建议复用。

**opencode（`anomalyco/opencode`，原 sst）**：MIT（DOCUMENTED [GitHub](https://github.com/anomalyco/opencode)）；它**自己就是 agent**（自有 build/plan agent 与模型 provider 层），不是 Claude Code / Codex 的包装；`opencode web` 在 127.0.0.1 随机端口起服务，可用 `OPENCODE_SERVER_PASSWORD` 保护，新版有一次性配对链接（DOCUMENTED：[opencode web docs](https://opencode.ai/docs/web/)）。对我们没用（换 agent 就失去了 CLI 原生 + 订阅这条线）。

**ACP 浏览器客户端 / 桥**（只看了搜索结果摘要，许可与维护 NOT VERIFIED）：mezame（ACP→WebSocket 管道，README 称刻意不做认证）、Chrome ACP（代理进程把 stdio 转 WebSocket）、Ngent（ACP→HTTP/JSON + Web UI）、ACP UI 的 web 版（只连远程 agent）、Crow UI、Frontman。共同点：都是“本地进程 spawn adapter，stdio↔WebSocket 转发”，没有一个带我们需要的策略层。来源见文末。

## C. ACP（Agent Client Protocol）

**协议（v1，DOCUMENTED：[overview](https://agentclientprotocol.com/protocol/overview)）**
- JSON-RPC 2.0；唯一定义的 transport 是 **stdio**（client 把 agent 作为子进程启动，换行分隔 JSON）；Streamable HTTP 还在 RFD 阶段（[transports](https://agentclientprotocol.com/protocol/transports)）。
- Agent 方法：`initialize`、`authenticate`、`session/new`、`session/prompt`、`session/load`（可选）、`session/set_mode`（可选）、`logout`、通知 `session/cancel`。Client 方法：`session/request_permission`、`fs/read_text_file` / `fs/write_text_file`（可选）、`terminal/create|output|wait_for_exit|kill|release`（可选）、`elicitation/create`（可选）。`session/update` 通知种类：消息块（agent / user / thought）、tool call 与更新、plan、available commands、mode 变化、通知、上下文压缩、subagent sessions。
- 内容块（[content](https://agentclientprotocol.com/protocol/content)）：`text`、`resource_link`（必须支持）；`image`（`data` base64 + `mimeType`，需 `promptCapabilities.image`）、`audio`（需 `.audio`）、`resource`（内嵌内容，典型来自 @ 提及，需 `.embeddedContext`）。
- 斜杠命令（[slash-commands](https://agentclientprotocol.com/protocol/slash-commands)）：agent 发 `available_commands_update{availableCommands:[{name, description, input?{hint}}]}`，可随时更新；client 把 `/name args` 当普通文本放进 `session/prompt`。
- Modes（[session-modes](https://agentclientprotocol.com/protocol/session-modes)）：`availableModes` / `currentModeId` / `session/set_mode` / `current_mode_update`；文档已声明将被 session config options 取代。
- Plan（[agent-plan](https://agentclientprotocol.com/protocol/agent-plan)）：`entries[{content, priority, status}]`，每次全量替换。
- Tool call（[tool-calls](https://agentclientprotocol.com/protocol/tool-calls)）：`toolCallId`、`title`、`kind`（read/edit/delete/move/search/execute/think/fetch/switch_mode/other）、`status`、`content`（含 `diff`、`terminal`、`session`）、`locations`、可选 `rawInput`/`rawOutput`。
- 审批：`session/request_permission{sessionId, toolCall, options[{optionId,name,kind: allow_once|allow_always|reject_once|reject_always}]}` → `selected{optionId}` 或 `cancelled`。**没有 `updatedInput` 的等价物**；`*_always` 由 agent 记忆，作用域由 agent 决定。
- Session（[session-setup](https://agentclientprotocol.com/protocol/session-setup)）：`session/new{cwd, mcpServers}`，MCP 支持 stdio（必选，含 `env`）、http（`url` + `headers`，可选）、sse；`session/load` 回放全部历史；`session/resume`（需 `sessionCapabilities.resume`）不回放。
- Terminal（[terminals](https://agentclientprotocol.com/protocol/terminals)）：命令由 **client** 执行（agent 请求 client 跑）；只有 client 宣告 `terminal:true` 时 agent 才可用。
- **版本**：ACP v2 在 2026-07 发布为 Draft/Preview，“可以开始用但未冻结”；破坏性变更包括：`session/prompt` 只确认插入、结束改为 idle `state_update`；删 `session/set_mode`（改 config option）、删 `session/load`（改 `session/resume` + `replayFrom`）、**删全部 `fs/*` 与 `terminal/*`**（client 端工具改走 MCP）；`plan` → `plan_update{planId}`；diff 结构改变；MCP 必须带 `type`、删 SSE（DOCUMENTED：[v2 migration](https://agentclientprotocol.com/protocol/v2/migration)）。

**`agentclientprotocol/claude-agent-acp`**（Apache-2.0，npm `@agentclientprotocol/claude-agent-acp`；DOCUMENTED [README](https://github.com/agentclientprotocol/claude-agent-acp)）
- 基于 Claude Agent SDK，经 SDK 运行真正的 `claude` CLI；独立发行包同时打包 `claude-agent-acp` 与 `claude`；`CLAUDE_CODE_EXECUTABLE` 可指定已有 CLI（README 警告此时 session MCP 配置含 env/headers 会出现在命令行上，其他本机用户可见）；`CLAUDE_AGENT_ACP_PROTOCOL=v1|v2|auto`；`main` 每次 push 发 preview 版。
- README 宣称：@ 提及、图片、带审批的 tool call、edit review、TODO、交互与后台 terminal、自定义斜杠命令、client MCP server（含 MCP-over-ACP）、嵌套 subagent 记录、`/mcp`、`/plugin`。
- initialize 宣告（READ-IN-SOURCE：[v1/acp-agent.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/v1/acp-agent.ts)）：`image:true`、`embeddedContext:true`、**无 audio**；`loadSession:true`；session 能力含 list / resume / close / delete / fork 等；MCP http/sse/acp。
- prompt 转换（READ-IN-SOURCE：[prompt-to-claude.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/prompt-to-claude.ts)）：image → base64 `image` 块（或 http url）；`resource_link` → 文本 `[@name](uri)`；内嵌 `resource` → 链接文本 + 末尾 `<context ref="uri">…</context>`；audio 被忽略。也就是说 “@ 提及”最终仍是给模型一段文本或内嵌内容，并没有 CLI 内部的特殊处理。
- 斜杠命令（READ-IN-SOURCE：[slash-commands.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/slash-commands.ts)）：列表来自 CLI 的 init（及 skill 信息），过滤掉无头不可用的 `clear cost keybindings-help login logout output-style:new release-notes todos` 和 `mcp`，自己实现 `/mcp`。
- 认证（READ-IN-SOURCE：[auth-methods.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/auth-methods.ts)）：宣告的都是 terminal 型方法——`claude-ai-login`（`auth login --claudeai`，Claude 订阅）、`claude-login`（远程/SSH 时走 `claude /login`）、`console-login`；没有 API key 方法。因为跑的是同一个 `claude` 二进制，**沿用已有 `~/.claude` 登录是 INFERRED**（实验 5）。
- 权限（READ-IN-SOURCE）：模式 `default / acceptEdits / plan / dontAsk / bypassPermissions / auto`，root 下禁用 bypass（`IS_SANDBOX` 可放开）（[permissions/modes.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/permissions/modes.ts)）；`allow_always` 生成的规则写入 **`localSettings`**（即项目里的 `.claude/settings.local.json`），allow 时 `updatedInput` 恒为原 input（[permissions/effects.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/permissions/effects.ts)）。client 可经私有 `_meta.claudeCode.options` 传 `tools`（缺省 `claude_code` 预设）、`disallowedTools`、`hooks`、`mcpServers`（与 adapter 的合并）、`allowDangerouslySkipPermissions:false`（去掉 bypass）；`cwd`、`permissionMode`、`canUseTool`、`executable` 被 adapter 接管（[new-session-meta.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/new-session-meta.ts)）。`settingSources`、`strictMcpConfig`、默认 env 是否整个 `process.env`：**NOT VERIFIED**（主文件约 577 KB，没读完；`settings.ts` 用 SDK `resolveSettings` 合并 user/project/local/managed 四层）。
- 规模与稳定性（INFERRED）：`src/` 下 v1、v2 两套实现、上百个文件，还带 “AIR” 私有扩展；跟进成本高，行为由 adapter 决定的地方很多。

**codex-acp**
- `zed-industries/codex-acp`（Rust）已于 2026-07-22 归档，开发迁到 `agentclientprotocol/codex-acp`（DOCUMENTED [旧 README](https://github.com/zed-industries/codex-acp)）。新版是 TypeScript，Apache-2.0，**启动 Codex App Server** 并把 ACP 翻译过去，npm 包自带兼容版 `@openai/codex`，`CODEX_PATH` 可换（DOCUMENTED [README](https://github.com/agentclientprotocol/codex-acp)）。
- 功能：模型 / effort / fast mode / 审批 / sandbox / **permission profile** 经 session options 选择；文本、图片、文件上下文 prompt；shell、文件改动、MCP、terminal、plan、token usage 事件；subagent session；client MCP；斜杠命令 `/status /mcp /skills /goal /review /review-branch /review-commit /compact /logout` + skills。
- 认证：ChatGPT 登录、`CODEX_API_KEY` / `OPENAI_API_KEY`、可选自定义网关。`INITIAL_AGENT_MODE` = `read-only | workspace-write | agent | agent-full-access | permission-profile:<id>`。是否支持我们的隔离 `CODEX_HOME`（README 没提）NOT VERIFIED（INFERRED：它启动的 app-server 继承进程 env，所以设 `CODEX_HOME` 大概率可行）。

**成熟度评估**（INFERRED）：协议本身清楚、编辑器生态（Zed 等）在用；但 v1→v2 正在大改（2026-07 起），两个关键 adapter 都在一年内换过仓库/语言并按 push 发 preview；对“编辑器里一个用户盯着一个 agent”的场景很合适，对我们“daemon 用确定性策略替用户批大部分请求、硬切工具集”的场景，协议层缺字段，只能靠各 adapter 的私有 `_meta`。

## D. 对 maestro-ai 的逐项映射

下面 (i)–(iv) 与总表一致，这里只补理由与工作量依据。

1. **图片**
   - (i) Codex：`turn/start` 的 `image{url}` / `localImage{path}`（DOCUMENTED：[Codex app-server](https://learn.chatgpt.com/docs/app-server.md)）。Claude：SDK 文档的流式输入示例就是 `{type:"image", source:{type:"base64", media_type, data}}`（DOCUMENTED：[streaming input](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode)）；SDK 是把同样的 message 写进 CLI 的 `--input-format stream-json`，所以我们直连大概率可用（INFERRED，实验 1）。
   - (ii) 能，但不比 (i) 多给什么。(iii) 思路可参考 CloudCLI（存 assets 目录、Claude 走 base64、Codex 走本地路径）。
   - (iv) **S–M**：`POST /api/sessions/<id>/attachments`（大小/类型限制、存数据目录、不进项目仓库）、前端粘贴/选图/缩略图、event log 只存引用不存 base64、Codex chat 的 `localImage` 路径由 app-server 读取还是沙箱内读取 NOT VERIFIED（实验 4）。
2. **@ 文件提及**
   - (i) 选择器完全是 UI + daemon 的事；Claude `-p` 下文本里的 `@path` 是否像 TUI 一样展开 NOT VERIFIED（实验 2）；Codex 有 `mention` 输入项与 `fuzzyFileSearch`（experimental）。
   - (ii) ACP 也只是把它变成文本链接或内嵌内容（claude-agent-acp 源码），不是“免费功能”。
   - (iv) **S–M**：daemon `GET /api/sessions/<id>/files?q=`（`git ls-files` + 过滤，只在 session cwd/worktree 内，复用 `fs-browse.ts` 的根目录限制与 §6.6 的 always-deny/保护路径），前端弹出列表。**设计冲突**：chat 没有文件工具、按设计看不到项目代码（§5.5、十九），所以 @ 提及只对 worker 与 dev mode 有意义；若 daemon 把文件内容内嵌进 chat 的 prompt，就破坏了 chat 的注入隔离——需要用户决定（建议：chat 中的 @ 只插入路径，供 chat 转交给只读子 session）。
3. **斜杠命令**
   - (i) Claude：init `slash_commands` + `commands_changed`；`/name args` 作为用户消息发送即可；交互式命令（`/theme` 等）不在列表里，发了会直接返回“不可用”（DOCUMENTED：[SDK commands](https://code.claude.com/docs/en/agent-sdk/slash-commands)）。Codex：`skills/list` + `skill` 输入项；`/review`、`/compact` 等对应的 app-server 方法 NOT VERIFIED。
   - (ii) ACP 只是转发同一份列表（claude-agent-acp 还过滤掉一批）。(iii) claude-agent-acp 的过滤表可参考（Apache-2.0）。
   - (iv) **S–M**：存最新命令列表、输入框 `/` 菜单、我们自己的少数命令（如 `/compact` 直接透传、`/clear` 映射到“新 session”）。**安全**：skill 可含 `` !`command` `` 动态上下文（在 Claude 看到 skill 之前执行）和 `allowed-tools` 预授权（DOCUMENTED 同页）；这两者是否绕过我们的 stdio 审批与 `--tools` NOT VERIFIED（实验 3）。在验证前，chat 不应派发项目 skill（INFERRED 风险：项目仓库里的 `.claude/commands` 是不可信输入）。
4. **语音**
   - (i)/(ii) 都不提供可用的东西（claude-agent-acp 无 audio）。
   - (iv) 分三档：手机/Mac 系统键盘听写，任何 textarea 都可用，**零代码**（INFERRED）；浏览器 Web Speech API（Safari 的 `webkitSpeechRecognition`），**S**，但麦克风类 API 需要 secure context，Tailscale 的 `http://100.x` 不行，要先上 HTTPS（`tailscale serve` 或证书）（INFERRED，NOT VERIFIED）；自托管 Whisper 兼容服务 + daemon 代理（CloudCLI 的做法），**M**。§1 把 Voice 列为非目标，需用户改决定。
5. **外部 MCP connector**
   - (i) Claude：继续 `--strict-mcp-config`，把用户选定的 per-project server 写进我们生成的 `--mcp-config`；它们的工具调用照常经 stdio 到我们的策略（未预放行 MCP = medium 卡片，§6.6）。claude.ai 远程 connector（OAuth）在 strict 下不加载；要用就得放开 strict（回到 ~194 工具、~200k token 问题，§6.1）或把单个 connector 的 URL 手动写进配置（OAuth 流程 NOT VERIFIED）。Codex：worker 已加载用户 MCP（§6.7）；chat 不能加载（S5b：MCP 在沙箱外运行，会泄漏）。
   - (ii) ACP `mcpServers` 同样只是“告诉 agent 去连哪些”，等价于我们的 `--mcp-config` / `mcp_servers`。
   - (iv) **M**：project 级 MCP 配置表 + UI、只允许 worker/dev、env/headers 的 secret 存放、审批卡显示 server 名、文档注明“MCP server 以用户身份在沙箱外运行”。§12 已把 per-project 外部 MCP 列为未决。
6. **核心需求**：硬工具 profile、带 `updatedInput` 与 `blocked_path` 的审批、env 白名单、订阅登录、resume、subagent 归属——CLI 原生通道全部已有并 OBSERVED；ACP 下要么靠私有 `_meta`（工具集），要么丢失（`updatedInput`、`blocked_path`、`decision_reason`、审批上的 `agent_id`、Claude 的 `rate_limit_event` 额度信息——ACP 是否有对应 NOT VERIFIED），要么多一个会写 `.claude/settings.local.json` 的 `allow_always` 选项需要我们永远不选。plan 事件两边都有，ACP 的 `entries{content,priority,status}` 可以直接借来当我们 `todo_list` 的归一化形状（**S**）。

## E. 选项与建议

| 选项 | 内容 | 主要风险 |
|---|---|---|
| (1) 自己的 UI + 现有 adapter，借鉴组件 | 原生实现 D 的五项；只从 MIT/Apache 项目借代码，AGPL 项目只看思路 | 工作量全在我们这边（但每项 S–M，合计约 M–L）；Claude 侧几项依赖未验证的 CLI 行为（实验 1–3） |
| (2) fork 开源项目 | 唯一功能完整且活跃的是 CloudCLI | AGPL + 附加条款；后端与我们的安全模型逐条冲突（客户端决定 permission mode/cwd、bypass/full-access、整份 env、settingSources 全开、`0.0.0.0`、PTY shell、插件、Codex 无审批）；没有 session 树/MCP 工具/策略，要移植进去；上游每周发版，fork 很快失去同步。Happy 是 MIT 但 UI 是 React Native + relay，不合我们的形态 |
| (3) daemon 不变，adapter 换成 ACP | `ClaudeAdapter` → claude-agent-acp，`CodexAdapter` → codex-acp | 丢审批关键字段（`updatedInput`、`blocked_path` 等）；工具硬切靠私有 `_meta`；v2 破坏性变更进行中；adapter 是庞大的第三方 Node 代码，跑在我们和 CLI 之间、拿着凭据和 env——等于把 M0 里逐条验证过的行为换成未验证的；而换来的五个功能并没有变“免费”（UI 照样要做） |
| (4) 混合 | (1) 为主；ACP 只作为将来接入第三种 agent 的可选 adapter（§13.2，按 `supportsHardToolBlock=false`，只能做沙箱 worker）；借 ACP 的数据形状（content block、`available_commands`、plan entries）设计我们的归一化事件 | 两套事件形状要对齐（小） |

**建议：选 (4)，即以 (1) 为主。** 理由：用户担心的“重造功能”主要是 UI 层的输入框功能，这部分无论走 CLI 原生、ACP 还是 fork 都要有人做；CLI 原生通道已经暴露了需要的东西（Claude 的 image 块 / `slash_commands`，Codex 的 `image`/`localImage`/`mention`/`skill`/`skills/list`），而我们的安全优势（硬工具集、确定性策略、env 白名单、strict MCP）恰恰依赖直接控制 CLI。建议顺序：图片（S–M）→ 斜杠命令（S–M，先做实验 3）→ @ 提及（S–M，只限 worker/dev，chat 规则请用户定）→ 语音先靠系统听写、要按钮时再上 HTTPS + Web Speech（S）→ 外部 MCP（M，§12 决定后）。

**便宜的实验（未做，只列做法；都用 haiku / 小模型、白名单 env、一次性临时目录）**
1. Claude stream-json 收图片：`claude -p --input-format stream-json --output-format stream-json --verbose --tools "" --strict-mcp-config`，stdin 写一行 `{"type":"user","message":{"role":"user","content":[{"type":"text","text":"What color is this?"},{"type":"image","source":{"type":"base64","media_type":"image/png","data":"<红色 1×1 PNG 的 base64>"}}]}}`，看回复与 `result`；再试 5 MB 级图片看上限与错误形态。
2. `-p` 下 `@path` 是否展开：在临时目录建 `secret.txt`（随机串），`--tools ""` 下发 “What is in @secret.txt? Reply with its content only.”；若回复含随机串 = CLI 展开了（且说明 `--tools ""` 挡不住 @ 展开，对 chat 是安全问题）；同时看 stream 里有无 Read tool_use / `can_use_tool`。再在 dev 工具集下重复，看是否走审批。
3. 斜杠命令与 skill 的安全：在临时项目建 `.claude/commands/t.md`（内容含 `` !`touch /tmp/maestro-skill-probe` `` 与 frontmatter `allowed-tools: Bash(touch:*)`）和一个同样内容的 `.claude/skills/t2/SKILL.md`；分别在 `--tools ""` 与 worker 工具集 + `--permission-prompt-tool stdio` 下发 `/t`、`/t2`，检查探针文件是否出现、有没有 `can_use_tool`；顺便记录 init 的 `slash_commands` 在各工具集下的内容，以及 `/compact`、`/context`、`/usage` 是否可用。
4. Codex 图片：worker 与 chat（`chat_min`）thread 各发一次 `turn/start{input:[{type:"text",…},{type:"localImage",path:"<数据目录内的 png>"}]}`，以及 `{type:"image",url:"data:image/png;base64,…"}`，看 chat 沙箱是否挡住 `localImage`（判断读取发生在 app-server 还是沙箱内）。
5. claude-agent-acp 是否用订阅登录（只读，不运行）：读其 `src/v1/acp-agent.ts` 的 `createSession` 里 `query()` 的 options（`settingSources`、`env`、`strictMcpConfig`、`pathToClaudeCodeExecutable`）和 SDK 对 `CLAUDE_CODE_EXECUTABLE` 的处理；若要实测，须先由用户批准在隔离环境运行第三方包（本次按规则未运行）。
6. Codex 斜杠命令：用 `codex app-server generate-json-schema`（我们已在 m0 K.1 用过）查 `review/start`、`thread/compact`、`fuzzyFileSearch` 等方法的确切名字与参数，再在 worker thread 上调一次 `skills/list`。
7. 语音的 secure context：在手机 Safari 打开 `http://100.x.x.x:PORT` 的一个测试页，检查 `window.isSecureContext` 与 `webkitSpeechRecognition` 是否可用；再用 `tailscale serve` 的 HTTPS 地址重复。

## 来源

- CloudCLI：[README](https://github.com/siteboon/claudecodeui) · [LICENSE](https://raw.githubusercontent.com/siteboon/claudecodeui/main/LICENSE) · [NOTICE](https://raw.githubusercontent.com/siteboon/claudecodeui/main/NOTICE) · [.env.example](https://raw.githubusercontent.com/siteboon/claudecodeui/main/.env.example) · [git tree](https://api.github.com/repos/siteboon/claudecodeui/git/trees/main?recursive=1) · [releases](https://api.github.com/repos/siteboon/claudecodeui/releases?per_page=5) · [claude-runtime.provider.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/providers/list/claude/claude-runtime.provider.ts) · [codex-runtime.provider.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/providers/list/codex/codex-runtime.provider.ts) · [websocket README](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/websocket/README.md) · [chat-websocket.service.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/websocket/services/chat-websocket.service.ts) · [auth.service.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/auth/auth.service.ts) · [useFileMentions.tsx](https://raw.githubusercontent.com/siteboon/claudecodeui/main/src/modules/chat/hooks/useFileMentions.tsx) · [useSlashCommands.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/src/modules/chat/hooks/useSlashCommands.ts) · [commands.routes.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/commands/commands.routes.ts) · [voice.service.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/server/modules/voice/voice.service.ts) · [chatPermissions.ts](https://raw.githubusercontent.com/siteboon/claudecodeui/main/src/modules/chat/utils/chatPermissions.ts)
- Happy：[README](https://github.com/slopus/happy) · [cli-architecture.md](https://raw.githubusercontent.com/slopus/happy/main/docs/cli-architecture.md) · [encryption.md](https://raw.githubusercontent.com/slopus/happy/main/docs/encryption.md) · [codex-app-server-migration.md](https://raw.githubusercontent.com/slopus/happy/main/docs/plans/codex-app-server-migration.md) · [claudeRemote.ts](https://raw.githubusercontent.com/slopus/happy/main/packages/happy-cli/src/claude/claudeRemote.ts) · [sdk/query.ts](https://raw.githubusercontent.com/slopus/happy/main/packages/happy-cli/src/claude/sdk/query.ts) · [permissionMode.ts](https://raw.githubusercontent.com/slopus/happy/main/packages/happy-cli/src/claude/utils/permissionMode.ts)
- 其他：[vibe-kanban](https://github.com/BloopAI/vibe-kanban) · [claude.rs](https://raw.githubusercontent.com/BloopAI/vibe-kanban/main/crates/executors/src/executors/claude.rs) · [codex.rs](https://raw.githubusercontent.com/BloopAI/vibe-kanban/main/crates/executors/src/executors/codex.rs) · [Crystal](https://github.com/stravu/crystal) · [claude-code-webui](https://github.com/sugyan/claude-code-webui) · [opencode](https://github.com/anomalyco/opencode) · [opencode web docs](https://opencode.ai/docs/web/)
- ACP 规范：[overview](https://agentclientprotocol.com/protocol/overview) · [content](https://agentclientprotocol.com/protocol/content) · [slash-commands](https://agentclientprotocol.com/protocol/slash-commands) · [tool-calls](https://agentclientprotocol.com/protocol/tool-calls) · [session-setup](https://agentclientprotocol.com/protocol/session-setup) · [session-modes](https://agentclientprotocol.com/protocol/session-modes) · [agent-plan](https://agentclientprotocol.com/protocol/agent-plan) · [transports](https://agentclientprotocol.com/protocol/transports) · [terminals](https://agentclientprotocol.com/protocol/terminals) · [v2 migration](https://agentclientprotocol.com/protocol/v2/migration)
- ACP adapter：[claude-agent-acp](https://github.com/agentclientprotocol/claude-agent-acp) · [v1/acp-agent.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/v1/acp-agent.ts) · [auth-methods.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/auth-methods.ts) · [permissions/modes.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/permissions/modes.ts) · [permissions/effects.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/permissions/effects.ts) · [new-session-meta.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/new-session-meta.ts) · [settings.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/settings.ts) · [slash-commands.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/slash-commands.ts) · [prompt-to-claude.ts](https://raw.githubusercontent.com/agentclientprotocol/claude-agent-acp/main/src/prompt-to-claude.ts) · [codex-acp（新）](https://github.com/agentclientprotocol/codex-acp) · [codex-acp（旧，已归档）](https://github.com/zed-industries/codex-acp)
- ACP 浏览器桥（仅搜索摘要）：[mezame](https://github.com/aichholzer/mezame) · [Chrome ACP](https://areo-joe.github.io/chrome-acp/reference/architecture.html) · [ACP UI web client](https://dev.to/formulahendry/acp-ui-supports-web-client-connect-to-any-remote-acp-agent-from-browser-aab) · [Crow UI](https://github.com/crow-cli/crow-ui) · [Frontman](https://frontman.sh/blog/building-agentic-harness-agent-client-protocol/) · [ACP clients list](https://agentclientprotocol.com/overview/clients)
- CLI 官方文档：[Agent SDK commands/skills](https://code.claude.com/docs/en/agent-sdk/slash-commands) · [Agent SDK streaming input（图片）](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode) · [Claude Code legal & compliance（认证与凭据使用）](https://code.claude.com/docs/en/legal-and-compliance) · [Codex app-server](https://learn.chatgpt.com/docs/app-server.md)

附注（订阅认证，DOCUMENTED：legal-and-compliance）：OAuth 订阅登录用于“Claude Code 与其他 Anthropic 原生应用的普通使用”；第三方开发者不得在自己的应用里提供 Claude.ai 登录或代用户路由订阅额度，但不妨碍终端用户用自己的订阅登录**未修改的** Claude Code 二进制。我们（以及 claude-agent-acp）都是运行未修改的 `claude` 并由用户经 Anthropic 自己的流程登录、只给本人用——INFERRED 属于允许的情形，非法律意见；CloudCLI Cloud 一类托管服务则不同。
