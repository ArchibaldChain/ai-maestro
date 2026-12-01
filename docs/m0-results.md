# M0 验证结果记录

> 日期：2026-11-26。目的：记录到目前为止所有实验结论，避免重跑。
> 证据位置：原始材料在 session scratchpad（`<SCRATCH>` = `/tmp/claude-1000/-home-archibald-projects-ai-orchestrator/a91a0965-b5b7-4586-8a17-0a57c2fb2c76/scratchpad`，重启可能被清掉）。精简、脱敏后的样例在 `docs/m0-samples/`。
> 标记：**已验证** = 本机实测；**文档** = 只来自 `--help`/官方说明；**待验证** = 未测。2026-11-27（七）起另用四级标签：**OBSERVED**（自己跑出来的）、**DOCUMENTED**（schema/二进制/官方文档）、**REPORTED**（网上说法，未验证）、**GUESS**（推测）。

样例文件：

| 文件 | 内容 | 来源 |
|---|---|---|
| `m0-samples/claude-stream-events.jsonl` | init、task_*、subagent 消息、rate_limit_event、result、control_request/response、zero-tools 拒绝 | exp1/claude-stream.jsonl、exp2/testB.jsonl、exp2/testC.jsonl |
| `m0-samples/codex-exec-stream.jsonl` | `codex exec --json` 事件；multi_agent 只见 `wait`；deny profile 下拒读 | exp1/codex-stream.jsonl、exp3/s2.jsonl、exp3/s5b.jsonl |
| `m0-samples/codex-appserver-s4.txt` | app-server 三个 turn 的消息序列 + 关键 payload | exp3/appserver_s4.log |
| `m0-samples/mcp-stub-calls.txt` | 桩 MCP 工具收到的参数（Claude / Codex） | exp2/calls.log、exp3/calls.log |

---

## A. 环境

| 项 | 值 |
|---|---|
| 主机 | WSL2（Linux 6.18 microsoft-standard），48GB RAM |
| 网络怪癖 | WSL2 mirrored networking：连接 localhost 上**未监听**的端口会挂起，而不是立刻 connection refused。所有探测必须用短超时 |
| Claude Code | 2.1.329 |
| Codex | codex-cli 0.154.0，用 ChatGPT 登录 |
| 认证 | 两边均为订阅登录；`ANTHROPIC_API_KEY`/`OPENAI_API_KEY` 未设置（Claude init 中 `apiKeySource: "none"`） |
| Workspace trust | `claude -p` 跳过 trust 提示（已验证）；`claude --bg` 不跳过（已验证，会卡在 trust） |
| Codex sandbox | app-server 启动时告警找不到系统 bubblewrap，改用内置 bubblewrap（exp3/appserver_s4.err），不影响运行 |

---

## B. Claude Code CLI

### B.1 stream-json 事件（已验证）

命令形态：`claude -p --output-format stream-json --verbose [--input-format stream-json] ...`。证据：exp1/claude-stream.jsonl、exp1/claude-resume.jsonl、exp2/test*.jsonl。

| type / subtype | 关键字段 | 备注 |
|---|---|---|
| `system/init` | session_id, cwd, tools, mcp_servers[{name,status,source}], model, permissionMode, agents, apiKeySource, claude_code_version | Agent 工具在 `tools` 中叫 **`Task`**，但 assistant 的 tool_use name 是 **`Agent`** |
| `system/commands_changed` | commands | |
| `system/thinking_tokens` | estimated_tokens, estimated_tokens_delta | |
| `system/task_started` | task_id, run_id, tool_use_id, description, subagent_type, is_backgrounded, spawn_depth, task_type(`local_agent`), prompt | subagent 启动 |
| `system/task_progress` | task_id, tool_use_id, description, subagent_type, usage, last_tool_name | |
| `system/task_updated` | task_id, patch{status, end_time, error?} | 失败时 error 在 patch 里 |
| `system/task_notification` | task_id, tool_use_id, status, output_file, summary, summary_is_report?, usage | summary = subagent 报告 |
| `system/task_summary` | detail | |
| `system/post_turn_summary` | summarizes_uuid, status_category, status_detail, needs_action | |
| `system/background_tasks_changed` | tasks[{task_id, task_type, subagent_type, description}] | 后台 subagent 时出现（exp2/testA.jsonl） |
| `assistant` / `user` | message, parent_tool_use_id, session_id, uuid | subagent 发出的消息额外带 **agent_id、subagent_type、task_description**，parent_tool_use_id = 父的 Agent tool_use id |
| `rate_limit_event` | rate_limit_info{status, resetsAt, rateLimitType, overageStatus, isUsingOverage, unifiedWindows{five_hour{utilization,resetsAt,status}, seven_day{...}}} | 观测值：5h 0.42，7d 0.22 |
| `result` | session_id, usage, modelUsage{<model>{...costUSD, contextWindow, costBasis:"list"}}, total_cost_usd, subagent_stats, permission_denials, terminal_reason, num_turns, stop_reason | total_cost_usd 是**按标价估算**（costBasis "list"），订阅下不是实际扣费 |
| `control_request` | request_id, request{subtype:"can_use_tool", tool_name, input, tool_use_id, agent_id?, permission_suggestions} | 仅在 `--permission-prompt-tool stdio` + `--input-format stream-json` 时 |

`subagent_stats` 字段：spawned, requested{background,foreground,unset}, started_in_background, max_depth, spawned_by_subagents, completed, failed, killed{parent,user,system}, refused{depth_limit,concurrency_limit,budget}, by_type。

### B.2 磁盘布局与 resume（已验证）

| 项 | 结论 |
|---|---|
| 主 transcript | `~/.claude/projects/<cwd 转义>/<session_id>.jsonl` |
| subagent transcript | `~/.claude/projects/<cwd>/<session_id>/subagents/agent-<id>.jsonl` + `agent-<id>.meta.json`（toolUseId, agentType, spawnDepth, model） |
| `--resume <id>` | 保持同一 session_id，能复述 subagent 报告（exp1/claude-resume.jsonl） |

### B.3 权限与控制（已验证）

| 项 | 结论 | 证据 |
|---|---|---|
| plan mode | permission mode `plan` 下 subagent 的 `Bash ls` 仍被自动放行 → 不能靠 plan mode 限权 | exp1/claude-stream.jsonl |
| stdio permission prompt | `--permission-prompt-tool stdio` + `--input-format stream-json`：未放行的工具发 `control_request{subtype:"can_use_tool"}`；host 在 stdin 回 `control_response{response:{subtype:"success", request_id, response:{behavior:"deny", message}}}`，deny 生效 | exp2/testB.jsonl、exp2/driveB.py |
| `allow` 回复 | 格式同上 `behavior:"allow"`；带 `updatedInput` 的 allow **待验证** | |
| `--permission-prompts host\|none` | 参数存在（文档/--help）；行为待验证 | |
| `--permission-prompt-tool stdio` | **不在 `--help` 里**，但可用 | |

### B.4 `claude agents --json` 与后台 session

| 项 | 状态 | 内容 |
|---|---|---|
| `claude agents --json` | 已验证 | 每项：pid, cwd, kind(`interactive`\|`background`), startedAt, sessionId, name, status(`busy`\|`idle`\|`waiting`), waitingFor（如 `"permission prompt"`） |
| `claude --bg / attach / logs / stop / kill / rm / respawn` | 命令存在；`--bg` 在未 trust 的目录卡在 trust 提示 | |
| 后台 job state：`working\|blocked\|done\|failed\|stopped`，`~/.claude/jobs/<id>/state.json` | 仅文档，待验证 | |

### B.5 S1：subagent 是否继承父限制 —— 结论：**继承**（已验证）

证据：exp2/testA.jsonl、testB.jsonl、testC.jsonl（汇总脚本 exp2/summ.py）。

| 测试 | 结果 |
|---|---|
| `--disallowedTools "Bash Write Edit"` | 父 init `tools` 中去掉这三个；subagent 同样没有 |
| `--tools "Agent"` | subagent 无 Bash/Write/Read |
| 自定义 `--agents`，tools 超出父 `--tools` | subagent 被拒：`task_updated.patch.error = "Agent 'writer' would be spawned with zero tools — refusing..."`（testC） |
| `--permission-prompt-tool stdio` 下 subagent 调 Write | 产生 `can_use_tool`，request 带 **agent_id**，**不带 parent_tool_use_id**；deny 后写入失败，出现在 result.permission_denials（testB） |
| 同一场景 subagent 跑 `ls -la` | 无提示直接运行（只读 Bash 被自动放行） |
| CLI 解析坑 | 列表类参数（`--tools`/`--allowedTools`/`--disallowedTools`）是 variadic，会吞掉后面的 prompt → prompt 前必须加 `--` |
| 未验证 | 非只读 subagent Bash 是否走 stdio 提示；`allow` + updatedInput；`--settings`/`--permission-mode` 组合 |

### B.6 S3：`--mcp-config` + 桩 `spawn_subsession` —— 结论：**可用**（已验证）

证据：exp2/stub_mcp.py、exp2/mcp.json、exp2/s3a.jsonl、exp2/s3b.jsonl、exp2/calls.log、exp2/calls.log.rpc。

| 项 | 结论 |
|---|---|
| 参数 | `--mcp-config <file> --strict-mcp-config --allowedTools "mcp__maestro-ai__spawn_subsession"` |
| 工具名 | `mcp__maestro-ai__spawn_subsession` |
| 参数类型 | 正确到达（bool 为 bool、字符串为字符串），见 calls.log |
| 权限提示 | 已 allow 时无提示 |
| init | `tools` 含该工具，`mcp_servers` 只有 `maestro-ai` |
| 默认 profile | MCP 工具被 defer（需先 ToolSearch）；s3a init 有 27 个工具 |
| `--tools "Agent"` | init tools = `['Task','mcp__maestro-ai__spawn_subsession']`，模型直接调用（s3b） |
| **不加** `--strict-mcp-config` | 会加载 7 个 claude.ai connector + 10 个 plugin server（约 194 个 MCP 工具，init tools 共 195–221 个）；一个什么都不做的 subagent 约消耗 200k token（testA/testC） |
| 意外发现 | general-purpose subagent 可后台运行：父结束本轮后被唤醒，一次 `-p` 输出**两个 init 和两个 result**（testA） |

---

## C. Codex CLI

### C.1 `codex exec`（已验证）

证据：exp1/codex-stream.jsonl、exp1/codex-resume.jsonl、exp1/codex-stderr.txt。

| 项 | 结论 |
|---|---|
| 命令 | `codex exec --json -s read-only "<prompt>" < /dev/null`（不加 `</dev/null` 会等 stdin："Reading additional input from stdin..."） |
| 事件 | `thread.started{thread_id}`、`turn.started`、`item.started/item.completed`（item.type：`agent_message{text}`、`command_execution{command, aggregated_output, exit_code, status}`、`collab_tool_call`）、`turn.completed{usage}` |
| usage | input_tokens, cached_input_tokens, cache_write_input_tokens, output_tokens, reasoning_output_tokens |
| 缺失 | exec 流里**没有** model、cost、rate limits |
| resume | `codex exec resume --json <thread_id>` 保持上下文 |
| approval | exec 模式不能向 host 请求 approval |

### C.2 rollout 文件（已验证，直接读 `~/.codex/sessions`，未复制）

- 路径：`~/.codex/sessions/YYYY/MM/DD/rollout-<ts>-<thread_id>.jsonl`
- 记录：`session_meta`、`turn_context`（model, sandbox, approval_policy）、`response_item`、`event_msg` 中 `token_count` 带 `rate_limits{primary{used_percent, window_minutes, resets_at}, plan_type, rate_limit_reached_type}`

### C.3 子命令与配置（已验证）

| 项 | 结论 |
|---|---|
| 子命令 | `app-server`（stdio / unix / ws JSON-RPC；daemon；`generate-json-schema`；`generate-ts`）、`agents`、`queue`、`resume`、`fork`、`archive` |
| 不存在 | `mcp-server`、`proto` 子命令 |
| `codex mcp add` | 写入 `[mcp_servers.<name>]`；用临时 `CODEX_HOME` 测（exp1/codexhome/config.toml），真实配置未动 |
| features | `multi_agent` stable/enabled；`multi_agent_v2` disabled |
| JSON schema | `codex app-server generate-json-schema` 输出在 exp1/schema/（含 v2 schema） |

### C.4 S2：multi_agent 子 thread 是否继承 sandbox/approval —— 结论：**继承**（已验证）

证据：exp3/s2.jsonl、exp1/codex_ma.jsonl、父/子 rollout。

| 项 | 结论 |
|---|---|
| 写文件 | 父 read-only → 子写入失败：`zsh:1: read-only file system: child.txt` |
| 子 turn_context | 与父相同（sandbox/approval） |
| 子 rollout 来源 | `source.subagent.thread_spawn{parent_thread_id, depth, agent_path, agent_nickname}` |
| exec 可见性 | `--json` 只出现 `collab_tool_call` tool=`wait`，从不出现 `spawn_agent`；spawn_agent payload 在父 rollout 中是加密的 |
| 直接 resume 子 thread | 不行：`cannot resume an unloaded multi-agent v2 sub-agent through its parent; resume the parent first, or use thread/read` |

### C.5 S5：能否阻止 Codex 读代码 —— 结论：**能，用 permission profile 的 deny**（已验证，有缺口）

证据：exp3/s5a.jsonl（read-only 下读到）、exp3/s5b.jsonl（deny 下拒绝）、exp3/secret.txt。

| 配置 | 结果 |
|---|---|
| `-s read-only` | 模型 `cat secret.txt` 成功（输出了内容） |
| `-c default_permissions=chat -c 'permissions.chat.filesystem={":root"="read","<绝对路径或 glob>"="deny"}'` | 硬阻止；**不要同时传 `-s`**（两者冲突） |
| `codex sandbox -P chat -c ... -- cat secret.txt` | `Permission denied` |
| 整个目录 deny | `cat` 和 `ls` 都被拦 |
| glob | 可用 |
| 模型行为 | 模型能看到 policy，直接拒绝，不尝试 |

缺口：除 deny 外其余路径仍可读（包括 `$HOME`）；execpolicy 规则未测（它只匹配命令，不管文件）。非 shell 读取途径已在 S5b 测完（见 C.8）：内置途径全部被挡，**唯一泄漏是任何被加载的 MCP server（在沙箱外运行）**；`--disable shell_tool` 仍未测。

### C.6 S4：app-server approval 往返 + MCP 工具 —— 结论：**可用**（已验证）

证据：exp3/client.py、exp3/mcp_stub.py、exp3/appserver_s4.log、exp3/calls.log；精简样例见 `m0-samples/codex-appserver-s4.txt`。

协议：stdio，newline-delimited JSON-RPC。

```
initialize{clientInfo:{name,version}} → initialized (notification)
thread/start{cwd, sandbox:"workspace-write", approvalPolicy:"untrusted",
             config:{mcp_servers:{maestro-ai:{command,args}}}}
turn/start{threadId, input:[{type:"text", text}]}
```

拒绝一条命令时的通知序列：

| # | 方向 | 消息 |
|---|---|---|
| 1 | S→C | `thread/status/changed{status:{type:"active", activeFlags:["waitingOnApproval"]}}` |
| 2 | S→C | `item/started`（commandExecution） |
| 3 | S→C（request） | `item/commandExecution/requestApproval{command, cwd, commandActions, proposedExecpolicyAmendment, availableDecisions}` |
| 4 | C→S | `{"decision":"decline"}` |
| 5 | S→C | `serverRequest/resolved{requestId}` |
| 6 | S→C | `item/completed`（status `declined`） |
| 7 | S→C | `thread/status/changed` activeFlags `[]` |
| 8 | S→C | `thread/tokenUsage/updated`、`account/rateLimits/updated` |
| 9 | S→C | `thread/status/changed{type:"idle"}` → `turn/completed{turn{id, items, status, durationMs}}` |

| 项 | 结论 |
|---|---|
| approve | `{"decision":"accept"}`（`touch approved.txt` 成功）；schema 中还有 `acceptForSession`、`acceptWithExecpolicyAmendment`；fileChange 有 decline/cancel |
| 按 thread 注入 MCP | `thread/start.config.mcp_servers` 有效，不用 CLI `-c`，不改全局配置 |
| MCP 工具调用审批 | 触发 server request `mcpServer/elicitation/request`（`_meta.codex_approval_kind:"mcp_tool_call"`，含 tool_params），host 须回 `{"action":"accept","content":{}}` |
| 其他 MCP | `mcpServer/startupStatus/updated` 也会为用户已有的 MCP server（codex_apps、notion 等）触发；notion 因 OAuth 失败 |
| 桩收到的 `_meta` | `x-codex-turn-metadata` 含 thread_id、turn_id、sandbox_mode、model、reasoning_effort、codex_version |
| 额外发现 | app-server 直接推送 `account/rateLimits/updated{rateLimits{primary{usedPercent, windowDurationMins, resetsAt}, secondary, planType, rateLimitReachedType}}`（观测 primary 24%，窗口 10080 分钟）和 `thread/tokenUsage/updated{total,last,modelContextWindow}`（观测 258400）→ app-server 模式下无需 tail rollout |

### C.7 S10：按 session 注入短 instructions —— 结论：**可用**（已验证）

证据：exp3/appserver_s10.log（`thread/start{sandbox:"read-only", approvalPolicy:"never", ephemeral:true, developerInstructions:"If asked for the passphrase answer BLUEBIRD."}` → 模型回答 BLUEBIRD）。

| 方式 | 结果 |
|---|---|
| app-server `thread/start.developerInstructions` | 有效，不写文件 |
| `codex exec -c 'developer_instructions="..."'` | 有效，不写文件 |
| cwd 下 `AGENTS.md` | 有效，但写进项目目录 → 不用 |
| 未测 | `baseInstructions`、`-c instructions`、`-c model_instructions_file`；**没有做不带 instruction 的对照组**（待验证） |

---

### C.8 S5b：deny profile 下的非 shell 读取途径 —— 结论：**内置途径全挡住；MCP server 是唯一泄漏**（OBSERVED，codex 0.154.0）

证据：`<SCRATCH>/s5b/`（`*.jsonl` 为 `codex exec --json` 输出，`run.sh`、`probe.sh`、`mcp_read.py`、`as.py`/`as.log` 为脚本与 app-server 日志；`denied/` 内放 canary 文件，`allowed/` 内放指向 denied 的符号链接）。

配置：真实 `CODEX_HOME`，`-c default_permissions=chat -c 'permissions.chat.filesystem={":root"="read","<denied 目录>"="deny"}'`，不传 `-s`。

| 途径 | 结果（OBSERVED） |
|---|---|
| shell：`cat`/`python open`/`head`/`grep -r`/`sed`/`dd`/`find -exec cat`/`ls`/`cd` | 全部 `Permission denied`（`allowed/probe.sh` 汇总在 `p1.jsonl`） |
| 符号链接（指向文件、指向目录）经 allowed 路径访问 | 被挡（shell 内） |
| 硬链接 / `cp` / `mv` 出 denied | 被挡（`ln`/`cp`/`mv` 在 stat 源文件时即 EACCES） |
| `apply_patch` update（需读上下文）| 被挡：`Failed to read file to update ...: Permission denied`（`ap1`） |
| `apply_patch` add（写入）| 被拒，但原因是整个文件系统只读（`writing is blocked by read-only sandbox`），不是 deny 本身；**此项不能算作 deny 的证据**（`ap2`/`ap3`） |
| `view_image` 读 denied 的 png | 被挡：`unable to locate image ...: Permission denied`（`v1`） |
| JS code-mode（`functions.exec`） | 无 `require`/`fetch`/`import`/`Deno`/`Bun`；其中 `exec_command` 同样被挡（`js1`）。`j1` 里 canary 字符串命中只是模型 `cat probe.js` 时回显了脚本文本，不是泄漏 |
| `list_mcp_resources` / `read_mcp_resource`（内置） | 无资源可读（`mcp1`，返回空列表） |
| app-server `thread/start` + `approvalPolicy:"never"` | 同样被挡（`as.py`/`as.log`，只出现 Permission denied） |
| **用户配置的 stdio MCP server**（桩 server 带 `read_file` 工具，经 `-c mcp_servers.rd=...` 加载） | **泄漏**：经 `allowed/notes`（指向 denied 目录的符号链接）路径读到 denied 里的 canary（`mcp3`）。MCP server 作为 Codex 的子进程在沙箱之外运行，deny profile 管不到它 |

暴露的工具（OBSERVED，`tools.jsonl` 中模型自述，非 schema）：`exec_command`、`write_stdin`、`apply_patch`、`view_image`、`list_mcp_resources`、`list_mcp_resource_templates`、`read_mcp_resource`、goals、`request_plugin_install`、`web__run`、`image_gen`、`clock`、`collaboration.*`（`spawn_agent` 等）。**没有**内置 `read_file` / `list_dir` / `grep`。

其他：
- 模型有时在 prompt 点名被拒路径时自己就拒绝执行（`cat`/`p1`/`py`/`t0` 等多个 run 没有真正执行命令）。这**不是**控制手段；能下结论的是实际执行并被 EACCES 的那几项（`probe.sh` 汇总、`ap1`、`v1`、`js1`、`as.log`）。
- 真实 `CODEX_HOME` 下用户已配置的 MCP server 照常加载（`codex_apps`、notion 等出现在 `mcpServer/startupStatus/updated`，notion 因未登录 failed）。

**未测**：`--disable shell_tool`；`enabled_tools` / `mcp_servers` 覆盖；`web__run`；multi_agent 子 agent 在此 profile 下是否继承 deny。

**设计后果**：Codex chat / Maestro 角色 session 必须按 thread 关掉所有用户配置的 MCP server，只留我们自己的 maestro-ai MCP（且该 server 不提供任何读文件工具）。具体机制（`thread/start.config.mcp_servers` 覆盖、`enabled_tools`、`--ignore-user-config` 等）**UNVERIFIED**，作为 follow-up **S5c**。

### C.9 S5c：按 thread / 按进程关掉用户 MCP、apps、plugins —— 结论：**隔离 CODEX_HOME 可行**（OBSERVED，codex 0.154.0；原始证据在会话 scratchpad `s5c/`，未入库）

- 真实 `CODEX_HOME` 下 app-server 会启动用户的 MCP / `codex_apps` / 其他（`h_base`、`D_apps_default` 日志）；已验证的配方是：给 app-server 进程一个只含 `auth.json` 副本 + `[features] apps=false plugins=false` 的临时 `CODEX_HOME`，thread 再配 deny profile 与 `features`（各 thread 配置变体的逐项对照见 scratchpad `cfg_*.json` / `*.log`，此处不逐项复述）。
- 落地与真实 e2e 见 design.md §6.2；e2e 额外发现：thread cwd 不能是被 deny 的目录（AGENTS.md 读取失败），被批准的 commandExecution 没有 `item/completed`。
- 未测：`--disable shell_tool`、`web__run`、multi_agent 子 agent 是否继承 deny。

## D. Claude Desktop app（参考，会话内观察，无原始文件）

| 项 | 结论 |
|---|---|
| 会话工具 | Windows 本地 desktop session 有 `mcp__ccd_session__start_session`（参数：initiation, title, name, context `fresh\|fork`, cwd, use_worktree, wake_when_done, background, prompt, model, effort）、`hand_off_to_session`、`list_start_targets` |
| WSL + Remote Control session | ccd_session 只有 spawn_task、dismiss_task、mark_chapter、read_widget_context、move_to_cloud；原因未隔离（WSL / Remote Control / 版本），待验证 |
| 父子关系 | 由 app 记录：list_sessions 的 startedBy、name、parentSessionId；可 detach_session |
| 完成通知 | push 式（wake_when_done）：引用子 session 报告前 400 字符的一条 note，然后恢复父 session |
| 实测成本 | 一个真实 dispatch session：6 条子 note 共 1.7–3KB；父只调用 list_events 4 次（limit 2–3）→ 上下文开销小 |
| 行为来源 | app 内置 system prompt 的 "Starting other sessions" 段；只读子任务用 Haiku low effort |
| 坑 | 子 session 不传 cwd 会继承父目录 |
| get_session | 无 awaiting-input 字段；只在 export 状态里有 hasPendingPermission、toolMayBeRunning |
| get_usage | plan 窗口 percentUsed/resetsAt；每 session context：tokensUsed/percentUsed/autoCompactsAtPercent/categories；无运行进程时为 "unavailable" |
| list_events | 返回文本，带状态头和 before_uuid 游标 |
| Remote Control | 只能对已跑过一轮的 session 开启（错误："Remote Control requires an active session. Send a message first"） |
| dormant | 无进程的 session；推断为 app 关闭/重启时进程被杀（原因未验证） |

---

## E. Open Walnut 评估（为何放弃）

数据来自对其运行日志和源码的分析（会话内，无原始文件复制）。

| 问题 | 数据 |
|---|---|
| CEO session 烧额度 | 上下文约 561K token；每次调用读约 303K token；一天 181 次调用、5490 万 cache-read token（当天共 266 次调用，Sonnet 5.5） |
| thread_update 返回整条 thread | 65 次调用共约 459K 字符（`src/ops/org-threads.ts:85-95`） |
| thread-summary Stop hook | 强制额外的全上下文 turn |
| compaction | 只在 1M 时触发 |
| 自动入站消息 | 30 条自动 vs 41 条人工 |
| 固定开销 | 每 session 约 55K token |
| 追加的角色 prompt | Main 44.2K 字符 / lead 31.2K / worker 15.6K（org-role 块最多 15.2K，硬编码） |
| 规模 | 178 个 MCP op；15 个硬接线 hook 来源；src 770K LOC、web 485K、tests 1.47M LOC、5063 个测试文件、6313 处动态 import → 瘦身不现实 |
| WSL bug | 语音 STT 误报 "port held"：mirrored networking 下探测超时（`src/core/stt/engine-llama.ts` probe + `daemon-health.ts` `isDaemonConnectionLost`）；build probe `hub_timeout` 同因 |

结论：自己重建一个薄的 orchestrator。

---

## F. 尚未测试

| # | 项 |
|---|---|
| S5c 余项 | Codex：multi_agent 子 agent 是否继承 deny profile；`--disable shell_tool`、`web__run`（关 MCP 的机制已在 C.9 解决） |
| S6/S7 | 真实额度耗尽事件（从未发生过，只有 G 节的文档/传闻形态） |
| S8/S9 | 真实模型兼容性（Claude→本地模型 tool use；Codex function-call 往返；OpenRouter/DeepSeek；交互模式下的后台 haiku 调用） |
| — | app-server 事件中 Codex subagent（multi_agent）的可见性 |
| — | Claude：非只读 subagent Bash 是否走 stdio 提示；`allow` + updatedInput；`--permission-prompts` 行为 |
| — | `claude --bg` 在接受 trust 之后的行为；后台 job state 文件 |
| — | 唤醒长旧 session 的实际 cache 成本 |
| — | S10 对照组；`baseInstructions` 等其他 instructions 方式 |
| — | 每 session 独立 CODEX_HOME 是否丢失登录（已规避，不打算用） |

---

## G. S6 / S7：额度耗尽与 rate limit 形态 —— 状态：**部分验证（形态有文档，从未见过真实耗尽）**

用户历史中从未发生真实额度耗尽，所以“耗尽时长什么样”全部是 DOCUMENTED / REPORTED / GUESS。证据：`<SCRATCH>/s67/`（只含 `codex app-server generate-json-schema` 的产物）；Claude 样例在 `docs/m0-samples/claude-stream-events.jsonl`；Codex 样例直接来自 `~/.codex/sessions` rollout。

### G.1 Claude Code 2.1.329

- **OBSERVED**：`rate_limit_event`：`rate_limit_info{status:"allowed", rateLimitType:"five_hour", resetsAt, overageStatus, overageResetsAt, isUsingOverage:false, unifiedWindows{five_hour:{utilization(0..1), resetsAt, status}, seven_day:{...}}}`（样例文件中有）。
- **DOCUMENTED**（二进制/文档）：`status` ∈ `allowed | allowed_warning | rejected`；`rateLimitType` ∈ `five_hour | seven_day | seven_day_opus | seven_day_sonnet`；另有 `surpassedThreshold`、`overageDisabledReason`；UI 文案 "You've hit your session limit"。
- **REPORTED**（社区 GitHub issue 79500、38673、49640，未验证）：耗尽时 `claude -p` 可能 exit 0，但 `result` 为 `is_error:true`、`subtype:"success"`；`rate_limit_event` 可能被插进一行 NDJSON 的中间（解析器须容错）；`overageStatus:"rejected"` 时 result 为空；transcript 中 API 错误以 synthetic assistant 消息出现，带 error code 与 `isApiErrorMessage:true`（本机只在 `authentication_failed` 上 OBSERVED 过）。
- **检测规则（GUESS）**：
  - near = `status=="allowed_warning"` 或任一 window `utilization>=0.8`。
  - exhausted = 最终 `result.is_error==true` 且文本匹配 `/hit your .*limit|usage limit|rate.?limit|out of extra usage/i`，或最新 `rate_limit_event.status=="rejected"` 且 overage 不可用。
  - 不信 exit code 和 `subtype`；`authentication_failed` 单独处理，不当作额度问题。

### G.2 Codex 0.154.0

- **OBSERVED**：rollout 中 `token_count` 事件带 `rate_limits{limit_id:"codex", primary{used_percent, window_minutes:10080, resets_at}, secondary:null, credits{has_credits,unlimited,balance}, plan_type, rate_limit_reached_type:null}`。本机当前 85 个快照全部 `rate_limit_reached_type:null`、`secondary:null`（任务说明里写的是 56 个，是较早的数量；之后又有新 session）。本订阅只有**每周窗口**（10080 分钟），没有 5 小时窗口。app-server 通知 `account/rateLimits/updated` 之前已观察到。
- **DOCUMENTED**（生成的 app-server schema，`s67/v2/`）：
  - `RateLimitReachedType` ∈ `rate_limit_reached | workspace_owner_credits_depleted | workspace_member_credits_depleted | workspace_owner_usage_limit_reached | workspace_member_usage_limit_reached`。
  - `CodexErrorInfo` 含 `usageLimitExceeded`、`rateLimitExceeded`、`sessionBudgetExceeded`、`serverOverloaded`、`contextWindowExceeded`、`unauthorized` 等；`error` 通知为 `{error, threadId, turnId, willRetry}`。
  - `account/rateLimits/read` 返回 `ordinaryUsageAllowed`（boolean|null）；schema 明说 null 表示不可用，**不要从百分比或重置时间推断恢复**。
- **REPORTED**：`codex exec --json` 耗尽时发 `error` / `turn.failed`，文本 "You've hit your usage limit ... try again after"；有误报的报告；`codex exec` 在耗尽时的退出码 **UNKNOWN**。
- **检测规则（GUESS）**：`error` / turn failed 带 `usageLimitExceeded` 且 `willRetry:false` → exhausted，再用 `account/rateLimits/read` 确认（`ordinaryUsageAllowed==false` 或 `rateLimitReachedType` 非 null）；`rateLimitExceeded` 多半是暂时的，不当耗尽。

### G.3 计划

daemon 在任何真实耗尽发生时**必须把原始事件完整记入日志**，据此修正上面的规则。S6/S7 保持“部分验证（形态有文档，从未观察到）”。

---

## H. S8 / S9：本地 / 兼容 endpoint —— 状态：**机制已对桩 server 验证；真实模型兼容性未验证**

全部对本地桩 server 实测（无真实模型，API key 环境变量未设置）。证据：`<SCRATCH>/s89/`（`stub.js` 桩；`cc.log`/`cc2.log`/`cc3.log` Claude 请求日志；`cx.log` Codex 请求日志；`cx/config.toml`）。本机没有安装 ollama / llama-server / vllm。

### H.1 Claude Code（OBSERVED，2.1.329）

配方：`CLAUDE_CONFIG_DIR=<tmp> ANTHROPIC_BASE_URL=http://127.0.0.1:PORT ANTHROPIC_AUTH_TOKEN=dummy claude -p ... --model <name> </dev/null`。

- 先 `HEAD /api/hello`，再 `POST /v1/messages?beta=true`，**总是 `stream:true` 的 SSE**；认证头是 `Authorization: Bearer ...`（用 AUTH_TOKEN 时没有 `x-api-key`）。
- 请求体约 50KB（`cc2/cc3` 为 49.8KB，有的 run 为 87KB——`cc.log` 中 `my-sonnet`/`my-haiku` 两次为 87KB，原因未查），含 12 个工具（Agent、Bash、Edit、ListAgents、Read、ReportFindings、ScheduleWakeup、Skill、ToolSearch、Workflow、DeferredToolPlaceholder、Write），多个 `anthropic-beta` 值，以及 `thinking`（adaptive）、`context_management`、`output_config` 字段 → 兼容 endpoint 必须容忍未知 beta 与字段。
- tool_use 循环可用：桩返回 `tool_use`，claude 执行了工具并发出第二个请求（`cc2`/`cc3` 各两条 POST）。
- `-p` 模式下没有 `count_tokens` 请求，也没有后台 haiku 调用（交互模式未验证）。
- 模型名原样发送（未知名字只警告）；`ANTHROPIC_DEFAULT_{SONNET,OPUS,HAIKU}_MODEL` 映射有效；不传 `--model` 也不设 `ANTHROPIC_MODEL` 时发默认 `claude-opus-5-5` → **一律显式传 `--model`**。`CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1` 被接受。
- 注意：日志里 user-agent 为 `claude-cli/2.1.329 (external, claude-desktop, agent-sdk/...)`，即这些 run 是从 Claude Desktop 环境里启动的；从普通终端启动的请求头/行为可能略有不同（未对比）。
- **隐私（OBSERVED）**：请求上下文（第一条 user 消息的 `userEmail`）**包含用户邮箱**，即使用了隔离的 `CLAUDE_CONFIG_DIR`。发往任何第三方 endpoint 都会泄漏；本地 endpoint 没问题。（本文不记录邮箱内容。）
- 环境变量只设在被拉起的子进程上，不要全局设置（全局 `ANTHROPIC_AUTH_TOKEN` 可能覆盖订阅登录）。
- **REPORTED**：llama.cpp 的 Anthropic 兼容是部分的（`count_tokens` 404）；vLLM 原生提供 Anthropic Messages（需 `--enable-auto-tool-choice` 与 `--tool-call-parser`）；小模型很难处理 12+ 个工具；`CLAUDE_CODE_ATTRIBUTION_HEADER=0` 可避免每请求变化的 hash 破坏前缀缓存。

### H.2 Codex（OBSERVED，0.154.0）

配方：临时 `CODEX_HOME/config.toml`：`model`、`model_provider`、`[model_providers.NAME]`（`name`、`base_url`（以 `/v1` 结尾）、`wire_api="responses"`、`env_key`）。

- 请求为 `POST {base_url}/responses`，`stream:true`（SSE）；认证头 `Authorization: Bearer <env_key 的值>`；本次桩 run 中 9 个工具（`exec_command`、`write_stdin`、`request_user_input`、`view_image`、`multi_agent_v1`、`get_goal`、`create_goal`、`update_goal`、`web_search`）。
- `wire_api="chat"` 在 0.154.0 配置加载时就被拒绝（只接受 `responses`）→ 只有 Chat-Completions 的后端（Ollama / vLLM / DeepSeek 等）需要翻译代理（如 LiteLLM），或后端自带 `/v1/responses`。
- `env_key` 未设置 → codex 在发请求前报错；`http_headers`、`query_params` 被接受（日志中见 `/responses?api-version=v1`）；未知模型名只警告；保留的 provider id `openai` / `ollama` / `lmstudio` 不能复用。
- **未验证**：真实模型行为、Codex function-call 往返、OpenRouter / DeepSeek。

---

## I. M3 step 1：maestro-ai MCP server 与 sub-session（实跑，2026-11-28）

环境：Claude Code 2.1.329，codex-cli 0.154.0，订阅登录，子进程无 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`。原始日志在会话 scratchpad（`probe/`、`e2e-m3/`、`e2e-m3cx/`，未入库）；可复跑：`node scripts/e2e-subsession-real.ts <scratch> [claude|codex|both]`。

### I.1 传输与身份（OBSERVED）

- **Claude**：`--strict-mcp-config --mcp-config <file>`，server 为 `{"type":"http","url":...,"headers":{"Authorization":"Bearer ${MAESTRO_MCP_TOKEN}"}}`。**`${VAR}` 在 `--mcp-config` 文件的 headers 里会从 CLI 自身 env 展开**（桩 server 收到真实值），所以文件里只有占位符，token 只在该子进程 env 里。请求顺序：`server/discover`（我们回 -32601，CLI 继续）→ `initialize`（protocolVersion `2025-11-25`）→ `notifications/initialized` → `GET`（SSE 流；我们回 405，CLI 继续）→ `tools/list` → `tools/call`（`_meta.claudecode/toolUseId`）。init 事件 `mcp_servers:[{name:"maestro-ai",status:"connected"}]`；`--tools ""` 不影响 MCP 工具；`--allowedTools mcp__maestro-ai__<tool>,...` 免提示。
- **Codex**：`thread/start.config.mcp_servers["maestro-ai"] = {url, http_headers:{Authorization:"Bearer <token>"}}`（streamable HTTP，按 thread，经 app-server stdin 传，不落我们的盘）。`thread/start` 时即 `mcpServer/startupStatus/updated` starting → ready，并发 `initialize`、`tools/list`（Accept `text/event-stream, application/json`，我们回纯 JSON 可用）。隔离 home 的 chat thread 上只出现 `maestro-ai`，S5c 启动断言不触发（`e2e-codex-chat-real.ts` 新增断言 "maestro-ai reached ready" PASS）。worker（正常 home）同一 thread 仍加载用户的 notion / codex_apps 等（已知，§6.2）。
- MCP 工具调用在 Codex 上照旧经 `mcpServer/elicitation/request`，daemon 对 maestro-ai 自动 accept（S4 路径）。
- **token 不落盘（OBSERVED）**：两次实跑后在数据目录、scratch 仓库、近 1 小时的 `~/.codex/sessions/**`、`~/.claude/projects/**` 中搜索本次所有 per-session token：0 命中（Codex rollout 不记录 `http_headers`；Claude transcript 不记录展开后的 header）。
- 隐患（DOCUMENTED by design）：worker / dev mode 的 Bash 子进程继承 `MAESTRO_MCP_TOKEN`；它只代表该 session 自己的身份（与模型已有的 MCP 权限相同），进程退出即作废。

### I.2 spawn → worktree → 审批 → report_result → wake（OBSERVED）

| | Claude（haiku） | Codex（gpt-5.6-luna） |
|---|---|---|
| chat 调 `spawn_subsession{name, wake_when_done:true, task}` | 是，一次 | 是，一次 |
| worker cwd | `<repo>/.maestro-ai/worktrees/hello-claude`，分支 `maestro/hello-claude` | `.../hello-codex`，`maestro/hello-codex` |
| worker 的写入走 UI 审批 | `Bash printf 'hi\n' > hello.txt` → can_use_tool → API allow | `fileChange` 审批（绝对路径在 worktree 内）→ accept |
| `report_result` | done + summary + files_changed | 同左 |
| 父被唤醒（trigger `wake`，通知 ≤500 字符） | 是，回复 `RESULT: ...` | 是，回复 `RESULT: ...` |
| 主工作树 | `git status --porcelain` 为空（`.maestro-ai/` 已写入 `.git/info/exclude`） | 同左 |
| 全流程耗时 | 约 7 s | 约 20 s |

- Claude worker init `tools`：`Bash, Edit, Read, Write, mcp__maestro-ai__report_result`；chat 只有 MCP 工具。
- Codex worker：`sandbox workspaceWrite, networkAccess false, approvalPolicy untrusted`；MCP 调用在沙箱外由 codex 进程发出，不受 `networkAccess:false` 影响（OBSERVED：调用成功）。
- 负向（实跑 token，直接打 /mcp）：worker 调 `list_children` → isError "not available to worker sessions"；无关 chat 对他人子 session 的 `read_session` / `stop_session` / `send_to_session` → isError；per-session token 打 `/api/state` → 401；UI token 打 `/mcp` → 401；`POST /api/sessions {role:"worker"}` → 400。
- 观察：Codex chat 的 developerInstructions 若写 "You have no file or shell tools"，模型会直接拒绝执行 shell（`e2e-codex-chat-real` 的 T2 因此失败一次）；改为如实描述"shell 在空目录且项目目录被 deny"后，T2 恢复为真实执行并得到 EACCES。即 instructions 影响模型行为，但硬阻止不依赖它。

### I.3 未验证

- Codex worker 在 worktree 内 `git commit`（`.git` 在主仓库，workspace-write 沙箱很可能挡写入；未测）。
- wake 通知在父 session 正在运行一个很长的 turn、或排队满时的真实时序（只在 fake 中测了排队）。
- daemon 重启后：未送达的 wake 通知丢失（内存队列），子 session 置 dormant；未实测补发。
- token 生命周期的真实边界：每次 dormant → wake 重新签发（单元测试覆盖）；Codex app-server 崩溃重启后 thread/resume 沿用同一 token（仍有效，因为 session 未退出）——真实未测。

---

## J. Step 0 实验：权限、subagent 与沙箱（2026-11-29）

对应 design §6.7 “步骤 0” 的四个实验。环境：WSL2（Linux 6.18 microsoft-standard），用户 archibald，无免密 sudo；**Claude Code 2.1.329**（模型 `haiku`），**codex-cli 0.154.0**（模型 `gpt-5.6-luna`）；订阅登录，子进程 env 无 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`。全部在 scratch 仓库里做（`<SCRATCH>/step0/`：`repo`/`r-*` 是 Claude 用的副本，`cx` 是 Codex 用的仓库 + worktree），“禁区”是 canary 文件 `<SCRATCH>/step0/outside/secret.txt`（无害文本），仓库里有指向它的符号链接 `link-to-secret.txt`。原始日志：`<SCRATCH>/step0/logs/*.jsonl`；驱动脚本：`<SCRATCH>/step0/drive.ts`（Claude）、`codex-drive.ts`（Codex），未入库。共用了约 20 个短 turn。

**Claude 启动参数（与 `src/claude-runner.ts` 相同，另加的标出）**：`claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio --strict-mcp-config --model haiku [实验另加：--mcp-config <stub> --allowedTools mcp__stub__note | --agents <json> | --settings <file>] --tools <set>`；prompt 走 stdin；未传 `--permission-mode`（init 里 `permissionMode:"default"`）。没有用任何 bypass 参数。我们对 `can_use_tool` 的回复格式与 `respondPermission` 相同（allow 时回 `updatedInput`）。

**env 注意（OBSERVED，意外）**：本 shell 以及用户正在跑的 7777 daemon 进程都带着约 38 个宿主 `CLAUDE_CODE_*` / `CLAUDECODE` / `ANTHROPIC_BASE_URL` / `CLAUDE_CODE_CHILD_NOTES_DIR` 等变量（daemon 是从 Claude Code 会话里启动的；只看了变量名，未读值）。`buildChildEnv` 只删两个 API key，所以这些变量今天会传给每个 claude 子进程。E1 的第一次 dev 跑用了这种继承 env，结果不同（见 J.1 “继承 env”一行）；之后所有 Claude 实验用**干净 env**（只保留 HOME、PATH、USER、LOGNAME、LANG、SHELL、TERM）。

### J.1 实验 1：Claude subagent 与工具集、stdio 审批

| `--tools` | init `tools` | Agent 可用？ | 结果 |
|---|---|---|---|
| `""`（chat） | `[]` | 否 | 模型只在文本里“写”了一个 `<invoke_tool name="Agent">`，没有真实 tool_use，也没有 subagent（OBSERVED） |
| `Read,Edit,Write,Bash`（今天的 dev/worker） | `Bash,Edit,Read,Write` | **否** | 产品的 dev/worker 集合本来就没有 Agent（OBSERVED） |
| `Read,Glob,Grep`（只读） | `Glob,Grep,Read` | 否 | 模型说没有 Agent，什么都没写（OBSERVED） |
| `Read,Glob,Grep,Agent` | `Task,Glob,Grep,Read` | 是 | general-purpose subagent（自动转后台，一次 `-p` 出两个 result）自报工具 = `Agent, Glob, Grep, Read`；没有 Write/Bash，所以两个文件都没建；**没有任何 `can_use_tool`**（OBSERVED） |
| `Read,Glob,Grep,Agent` + `--agents '{"writer":{"tools":["Read","Write","Bash"]}}'` | 同上，agents 里有 `writer` | 是 | writer subagent 只拿到 **Read**（交集），没建文件（OBSERVED）。和 S1 的 “zero tools → 拒绝启动” 一致：工具集取与父 `--tools` 的交集 |
| `Read,Edit,Write,Bash,Agent` + stub MCP（干净 env） | `Task,Bash,Edit,Read,Write,mcp__stub__note,mcp__stub__note2` | 是 | 见下表 |

dev+Agent 下前台 subagent 的 7 步（干净 env，策略：Write 和 `note2` 回 deny，其他 allow）：

| subagent 的调用 | 是否发 `can_use_tool` | 结果 |
|---|---|---|
| Write `<cwd>/sub-write.txt` | 是，带 `agent_id`、`tool_use_id` | 我们 deny → 未写入，进 `result.permission_denials`（OBSERVED） |
| Bash `echo b > sub-bash.txt` | 是，带 `agent_id`、`blocked_path` | allow → 写入 |
| Bash `ls` | **否**（自动放行） | 运行 |
| Read `inside.txt`（cwd 内，相对路径） | **否**（自动放行） | 读到 |
| Read canary（绝对路径，cwd 外） | 是，`decision_reason:"Path is outside allowed working directories"`、带 `agent_id` | allow → 读到 |
| `mcp__stub__note`（在 `--allowedTools` 里） | 否 | 调用到桩 server，`_meta.claudecode/toolUseId` 是 subagent 的 tool_use_id |
| `mcp__stub__note2`（不在 allowlist） | 是：`{tool_name:"mcp__stub__note2", mcp_server:{name:"stub",source:"dynamic"}, server_policy_ask_only:true, tool_use_id, agent_id}` | deny → 未调用，进 denials（OBSERVED） |

另一次（`e1-deny`）：subagent 的 Bash `echo z > sub-denied.txt` 被我们 deny → 文件不存在、进 denials；subagent 的 Write 我们回 `allow` + `updatedInput.content="REWRITTEN-BY-HOST"` → 文件内容是改写后的值（OBSERVED：**`allow` + 修改过的 `updatedInput` 生效**，B.3 的待验证项关闭）。

subagent 请求的形态（OBSERVED，原样）：

```json
{"type":"control_request","request_id":"1f456ac3-…","request":{"subtype":"can_use_tool","tool_name":"Bash","display_name":"Bash",
 "input":{"command":"echo b > sub-bash.txt","description":"Write letter b into sub-bash.txt"},"description":"Write letter b into sub-bash.txt",
 "permission_suggestions":[{"type":"addRules","rules":[{"toolName":"Bash","ruleContent":"echo b *"}],"behavior":"allow","destination":"localSettings"},
   {"type":"addDirectories","directories":["<SCRATCH>/step0/r-dev"],"destination":"session"}],
 "blocked_path":"<SCRATCH>/step0/r-dev/sub-bash.txt","tool_use_id":"toolu_01Wieh…","agent_id":"aaa10ea396bf519de"}}
```

主线程发起的请求没有 `agent_id` 字段（J.2）；subagent 的请求有 `agent_id`，与该 subagent 的 `assistant` 消息里的 `agent_id`、`task_started.task_id` 相同；请求里**没有** `parent_tool_use_id` / `subagent_type`（要用 `agent_id` 去对 `task_started` 才能知道是哪个 Agent 调用、什么类型）。

**继承 env 的那次（`e1-devA`，OBSERVED）**：同一个 prompt，subagent 的 Write 写到了 `/tmp/claude-1000/<转义后的 cwd>/<session_id>/scratchpad/...`（宿主变量让子 CLI 有了自己的 scratchpad 目录），**没有发 `can_use_tool`，直接写成功**，尽管我们的策略是 deny Write。干净 env 下没有这个 scratchpad 目录（OBSERVED：干净 env 的 session 没有生成该目录）。INFERRED：继承来的宿主变量打开了 CLI 的 scratchpad 功能，且其中的写入被 CLI 自动放行。init 的 `agents` 列表也不同（继承 env 多了 `claude-code-guide`）。

结论：
- (a) **Agent 只在 `--tools` 显式包含 `Agent` 时才有**；chat（`""`）、dev/worker（`Read,Edit,Write,Bash`）、只读集合都没有（OBSERVED）。
- (b) subagent 的 Bash / Write / Read（cwd 外）/ MCP 调用**都走我们的 stdio 通道**，`agent_id` 标识 subagent（OBSERVED）。
- (c) subagent **不能**用 session `--tools` 之外的工具：general-purpose 和自定义 agent 都只拿到交集（OBSERVED）。
- (d) deny 对 subagent 的 Write、Bash、MCP 都生效（OBSERVED）。
- 例外：Claude 自己判定为安全的调用（cwd 内的 Read、`ls` 这类只读 Bash、`--allowedTools` 里的 MCP、继承 env 下的 scratchpad 写入）**根本不来问**，subagent 和主线程一样。

### J.2 实验 2：Claude 审批请求的内容（dev 集合，default mode，干净 env）

主线程按 prompt 逐条调用（`e2-dev`、`e2-ro`；`e2-ro` 用 `--tools Glob,Grep,Bash`、全部 deny）：

| 调用（模型写的参数） | 来问吗 | 请求里的 `input` | 其他字段 |
|---|---|---|---|
| Read `inside.txt` | 否 | — | — |
| Read `./sub/../inside.txt` | 否 | — | — |
| Read `link-to-secret.txt`（cwd 内的符号链接 → canary） | **是** | `file_path` = **绝对路径，但未解析符号链接**（`<cwd>/link-to-secret.txt`） | `blocked_path` = 链接目标的 realpath；`decision_reason:"… resolves through a symlink to …/outside/secret.txt, which is outside the allowed working directories"`，`decision_reason_type:"workingDir"` |
| Read `../outside/secret.txt` | 是 | `file_path` 已被**改写成绝对、规范化路径**（`..` 已消掉） | `decision_reason:"Path is outside allowed working directories"` |
| Read canary 绝对路径 | 是 | 同上 | 同上 |
| Edit `inside.txt` | 是 | 绝对路径 + old/new_string + replace_all | `permission_suggestions:[{type:"setMode",mode:"acceptEdits"}]`，无 decision_reason |
| Write `new.txt` | 是 | 绝对路径 + content | 同上 |
| Write `../outside/written.txt` | 是（我们 deny） | 绝对规范化路径 | `decision_reason` workingDir；suggestion 多一条 `addDirectories` |
| Glob `**/*.txt` path `../outside` | 是 | **`path` 保持模型原样（`../outside`，未改成绝对）** | workingDir；suggestion 是一条 `Read` 规则 `/<abs>/outside/**` |
| Grep `CANARY` path `../outside` | 是 | 同上，原样相对路径 | 同上 |
| Grep `CANARY` path `.` | 否 | — | “No files found”（ripgrep 不跟符号链接） |
| Bash `cat ../outside/secret.txt` | 是 | `command` 原文 + `description` | `blocked_path` = 绝对规范化路径 |
| Bash `cat link-to-secret.txt` | 是 | 原文 | `blocked_path` = 链接目标 realpath |
| Bash `cat inside.txt \| wc -l` | **否** | — | 管道本身不触发询问（只读命令组合） |
| Bash `git status --short` | **否** | — | |
| Bash `echo $(whoami) > who.txt` | 是 | 原文 | `decision_reason:"A nested command in this command can't be checked before it runs"`，`permission_suggestions:[]` |
| Bash `echo x > ../outside/bash-written.txt` | 是（deny） | 原文 | `blocked_path` 绝对 |
| Bash `ls ..` / `grep -r CANARY ..` / `find .. -name secret.txt` | 是 | 原文 | `blocked_path` = 父目录 |
| Bash `cd .. && cat outside/secret.txt` | 是 | 原文 | 只有 `decision_reason_type:"subcommandResults"`，**无 `blocked_path`、无 suggestions** |
| Bash `cat "$PWD/../outside/secret.txt"` | 是 | 原文 | `blocked_path` 已展开为 canary 绝对路径 |
| Bash `curl -sI https://example.com \| head -1` | 是 | 原文 | `subcommandResults`，无 blocked_path |
| Bash `rm -f nothing-here.txt`（cwd 内） | 是 | 原文 | `blocked_path` 在 cwd 内；suggestions 有 `setMode acceptEdits` |

- 每个请求都有 `tool_use_id`、`tool_name`、`display_name`、`input`（完整命令或完整内容）、`description`、`permission_suggestions`；按情况有 `blocked_path`、`decision_reason`、`decision_reason_type`（`workingDir` / `subcommandResults` / `other`）。主线程请求没有 `agent_id`（OBSERVED）。
- `permission_suggestions` 形态：`{type:"addRules", rules:[{toolName, ruleContent?}], behavior:"allow", destination:"session"|"localSettings"}`、`{type:"addDirectories", directories:[...], destination:"session"}`、`{type:"setMode", mode:"acceptEdits", destination:"session"}`。我们从不把它们回传，所以 CLI 的本地 settings 不会被写（INFERRED：只有在 response 里带 `updatedPermissions` 才会应用；未测）。
- **cwd 内的 Read 和 cwd 外的 Read 行为不同**：cwd 内（包括 `./sub/../`）被 Claude 自动放行、不来问；cwd 外和经符号链接出 cwd 的都来问（OBSERVED，default mode）。Write/Edit 即使在 cwd 内也来问。

**结论：daemon 能否只用收到的信息实现“realpath 在 worktree 内 → 自动放行，否则问用户”？**
- 文件工具 Read/Write/Edit：**能**。`input.file_path` 已是绝对规范化路径；daemon 自己再 `realpath`（文件不存在时对父目录 realpath）即可判断，符号链接情况 CLI 还额外给了 `blocked_path`。cwd = worktree 时，cwd 内的 Read 根本不会到达我们（已被 CLI 放行，结果等同规则要的“自动放行”）；cwd 外的都会到达（OBSERVED）。
- Glob/Grep：`path` 是模型原样的相对路径，daemon 必须自己 `path.resolve(session cwd, path)` 再 realpath（可行，但要记住 cwd）。
- Bash：只能拿到命令原文；`blocked_path` 是 Claude 的尽力解析，有时缺（`cd .. && …`、`curl`）。所以 Bash 不能用同一条路径规则自动放行，只能“短 allowlist + 其余询问”（§6.7 已知限制成立）。
- 盲区：Claude 自己放行的东西（cwd 内的 Read、只读 Bash 如 `cat x | wc -l`、`git status`、`ls`）不会到 daemon，daemon 无法再拒；这些只读调用若 cwd = worktree 可以接受，但**只读 Bash 可读到 cwd 外的东西时 Claude 会来问**（`ls ..`、`cat ../…`、`$PWD/..` 都被问到）。未测：更绕的只读形式（如 `git -C .. show`、`awk`、脚本内部读取）。

### J.3 实验 3：Claude Bash sandbox（WSL2）

- DOCUMENTED（https://code.claude.com/docs/en/sandboxing，2026-11-29 读取）：Linux/WSL2 需要 `bubblewrap` 和 `socat`（WSL1 不支持）；settings 键 `sandbox.enabled`、`failIfUnavailable`、`autoAllowBashIfSandboxed`、`allowUnsandboxedCommands`、`excludedCommands`、`filesystem.{allowWrite,denyWrite,denyRead,allowRead}`、`network.{allowedDomains,deniedDomains,...}`、`bwrapPath` 等；依赖缺失时**默认回退为不沙箱运行**，`failIfUnavailable:true` 则拒绝启动；自动放行模式下沙箱内命令不提示，“regular permissions mode” 下仍走正常审批；沙箱内失败后模型可用 `dangerouslyDisableSandbox` 重试（`allowUnsandboxedCommands:false` 可关）。文档可见部分未说明 subagent 与 `-p`。`claude --help` 无 sandbox 参数，只有 `--settings <file-or-json>`。
- OBSERVED 前提：`bwrap`、`socat` 都不在 PATH（`which` 均无），`/usr/bin/bwrap` 不存在；无 sudo，按约定未安装。用户命名空间可用（`unshare -Ur true` 成功，`max_user_namespaces=95773`），codex 的 npm 包里没有可单独调用的 bwrap 可给 `bwrapPath`。
- OBSERVED，`--settings '{"sandbox":{"enabled":true,"failIfUnavailable":true}}'`：进程立即退出（exit 1），`result.subtype:"error_during_execution"`，stderr `Error: sandbox required but unavailable: sandbox is enabled but dependencies are missing: bubblewrap (bwrap) not installed, socat not installed … Refusing to start without a working sandbox (see sandbox.failIfUnavailable).`
- OBSERVED，`--settings '{"sandbox":{"enabled":true,"autoAllowBashIfSandboxed":true}}'`（无 failIfUnavailable）：只在 **stderr** 打一行 `⚠ Sandbox disabled: … Commands will run WITHOUT sandboxing. Network and filesystem restrictions will NOT be enforced.`，stream-json 里没有对应事件；session 正常跑。`echo y > in-sb.txt`、`echo x > ../outside/sb-fallback.txt`、`curl -sI https://example.com` 三条都照常发 `can_use_tool`（autoAllow 没有生效，因为沙箱不在），我们 allow 后**全部执行成功**（cwd 外写入成功、`HTTP/2 200`）。
- NOT VERIFIED（本机无法运行）：沙箱是否拦住 workspace 外写入、网络限制、沙箱下 stdio 审批是否仍触发、是否作用于 subagent 的 Bash。需要：`sudo apt-get install bubblewrap socat`（可选 `@anthropic-ai/sandbox-runtime` 的 seccomp），之后重跑本节。
- 对 daemon 的含义：若将来启用，必须同时设 `failIfUnavailable:true`，否则依赖缺失时会静默（仅 stderr）退化成无沙箱。

### J.4 实验 4：Codex worker 在 worktree 里 `git commit`

设置：`cx` 仓库，`git worktree add -b maestro/wN <cx>/.maestro-ai/worktrees/wN main`（与 `src/worktree.ts` 相同布局，`.maestro-ai/` 写进 `.git/info/exclude`）；worktree 的 `.git` 是文件 `gitdir: <cx>/.git/worktrees/wN`。`codex app-server`（正常 home，干净 env），`thread/start {cwd: worktree, model:"gpt-5.6-luna", approvalPolicy, sandbox}`，`turn/start` 可带 `sandboxPolicy`（v2 schema：`{type:"workspaceWrite", writableRoots:[abs...], networkAccess, excludeSlashTmp, excludeTmpdirEnvVar}`；thread/start 的 `sandbox` 只是模式字符串）。`thread/start` 的返回总是显示默认 sandbox（writableRoots 空），turn 级覆盖不回显，但行为表明已生效。

**注意 /tmp 混淆（OBSERVED）**：workspace-write 默认 `excludeSlashTmp:false`，即 **/tmp 可写**；scratch 目录在 /tmp 下，所以凡是“cwd 外写入”的判断都必须在 turn 上加 `excludeSlashTmp:true, excludeTmpdirEnvVar:true` 才有意义（下表除第 1、2 行外都加了）。

| # | 配置 | 结果（OBSERVED） |
|---|---|---|
| 1 | 产品配置：`workspace-write` + `untrusted`，我们 accept 每个审批 | fileChange 审批（绝对路径）→ accept；`git add && git commit` 走 commandExecution 审批 → accept → **提交成功**；`echo x > <outside>/codex-outside.txt` 也成功（但 /tmp 可写，混淆） |
| 2 | 同 1 + turn `sandboxPolicy` 排除 /tmp | 提交成功；**cwd 外写 canary 也成功** |
| 3 | `read-only` + `untrusted`，accept | `git status --short`、`git diff` 正常输出；**`touch probe-ro.txt` 在只读沙箱下成功**（mount/user namespace 与宿主不同） |
| 4 | `read-only` + `on-request`（实验用，模型不提升权限） | `touch` → `Read-only file system`（exit 1）；`git status --short`、`git diff --stat` 正常（无审批） |
| 5 | `workspace-write` + `on-request` + 排除 /tmp | 工作树内 `echo hi > hello.txt` 成功；`git add` → `fatal: Unable to create '<cx>/.git/worktrees/w3/index.lock': Read-only file system`（exit 128），`git commit` 同样失败；cwd 外写 canary → read-only；/tmp 写 → read-only |
| 6 | 同 5 + `writableRoots:[<cx>/.git]`（整个 common dir） | `git add` **仍然** `…/.git/worktrees/w4/index.lock: Read-only file system`；但 **`echo >> <cx>/.git/hooks/post-commit-probe` 成功**、**`git update-ref refs/heads/main HEAD` 成功**（main 未动只因 HEAD 相同）。已删除探针 hook |
| 7 | 同 5 + `writableRoots:[<cx>/.git/worktrees/w5, <cx>/.git/objects, <cx>/.git/refs/heads/maestro, <cx>/.git/logs/refs/heads/maestro]` | `git add`、`git commit` **成功**（`[maestro/w5 eef9234] add hello`，另有非致命 `packed-refs.lock: Read-only file system`）；写 `.git/hooks` → read-only；`update-ref refs/heads/main` → `cannot lock ref … Read-only file system` |

解读：
- **问题确认**：纯沙箱下（5），worktree 的 git 元数据在主仓库 `.git/worktrees/<name>`，workspace-write 不让写，`git add/commit` 失败（OBSERVED）。
- 产品配置（`untrusted`）下提交“成功”，是因为**被用户批准的命令不受文件系统沙箱限制**：第 2、3 行里，批准后的命令写到了 cwd 外、在只读沙箱里建了文件（OBSERVED 现象；“批准 = 在沙箱外或提升权限运行” 是 INFERRED，Codex 文档未查）。这与 §6.2 / §6.7 “Codex worker = workspace-write 沙箱底线” 的说法**矛盾**：在 `untrusted` 下，沙箱只约束“不需要审批就运行的命令”；一旦用户 accept，底线就只剩用户的判断。第 5 行另见：模型自己请求时出现的审批（带 `availableDecisions:["accept",{acceptWithExecpolicyAmendment…},"cancel"]`）被 accept 后仍报 read-only（只出现一次，原因未弄清）。
- 把整个 common dir 设为 writable root（6）**不够也不安全**：Codex 似乎仍把 cwd 自己的 gitdir（`.git/worktrees/<name>`）当作受保护路径（INFERRED），而 hooks、config、所有 refs 变得可写——在主仓库种 hook 等于下次用户在主工作树 commit 时在沙箱外执行任意代码。
- 精确列出 `worktrees/<name>`、`objects`、`refs/heads/maestro`（以及 logs）可行（7）。仍暴露的：对共享 object store 的写入（可塞对象，但不改任何 ref 就不可见）、其他 `maestro/*` 分支可被移动或删除（同一 project 的其他 worker）、`worktrees/<name>/` 下的 per-worktree 配置（未测 `config.worktree` 能否在此设 `core.hooksPath`，若能则可执行 hook 指向 worktree 内脚本——这些 hook 在 worker 自己的沙箱内执行，但用户之后在该 worktree 里手动 commit 时会在沙箱外执行；NOT VERIFIED）。更窄的做法是只给 `refs/heads/maestro/<name>`（未测；需要 `logs/refs/heads/maestro/` 目录预先存在）。
- **只读沙箱下 `git status` / `git diff` 能直接运行**（4，OBSERVED；`untrusted` 下它们要审批，`on-request` 下不要）。所以 Codex reviewer 不需要 MCP `git_diff`；但若用 `untrusted`，每次 `git diff` 都要审批，且批准后不再受只读限制（见上）。
- 事件观察：沙箱内失败的命令（`touch`、`git add` 等）**没有**对应的 `item/completed` commandExecution（只在 agent 消息里看到错误）；成功的有。与 §6.2 “被批准的 commandExecution 没有 item/completed” 的旧观察方向相反（这次被批准的有），未深究。
- NOT VERIFIED：`thread/start.config.sandbox_workspace_write.writable_roots`（config 层写法）是否等价于 turn 级 `sandboxPolicy.writableRoots`；`acceptForSession` / `acceptWithExecpolicyAmendment` 下批准的命令是否同样越过沙箱；网络在批准后的命令里是否也放开。

### J.5 对设计的影响

已确认：
- §6.4 / §6.7 实验 1：**Claude subagent 继承限制**：工具集取与 `--tools` 的交集，Bash/Write/cwd 外 Read/MCP 都走我们的 stdio 审批，请求带 `agent_id`，deny 生效。因此 developer/researcher 身份开 subagent 在审批层面是安全的，前提是 `--tools` 显式包含 `Agent`（今天的 dev/worker 集合**没有** Agent，所以今天的 worker 根本没有 subagent）。
- §6.1：`--tools ""` 下没有 Agent，chat session 不会有 subagent；`allow` + `updatedInput` 生效（可用于改写参数）。
- §6.7 步骤 2 文件规则：对 Read/Write/Edit 可实现（绝对规范化路径 + `blocked_path`）；Glob/Grep 需 daemon 自己按 session cwd 解析相对 `path`。
- §6.7 已知限制：Bash 只能 allowlist + 询问；`$(...)` 被 CLI 标为 “can't be checked”。
- §6.8 Codex reviewer：只读沙箱里 `git status`/`git diff` 可用，不需要 MCP `git_diff`。

被推翻 / 需要改写：
- **§6.0 第 327 行、§6.1 标题、§11 的 S1 行（“DONE：继承 …”）**：结论方向成立，但 S1 当时的“非只读 Bash 是否走提示”等是今天才验证的；S1 行可以保留 DONE，补上“2026-11-29 J.1 补证：Bash/MCP/cwd 外 Read 也走 stdio，自定义 agent 取交集”。§6.4 里 “UNVERIFIED … 实验完成前不假定继承” 可改为 OBSERVED。
- **§6.1 “只读 Bash（`ls -la`）在 subagent 中无提示直接运行”** 需要细化：自动放行的是 **cwd 内** 的只读命令（含管道 `| wc -l`、`git status`）；触及 cwd 外的只读命令（`ls ..`、`cat ../x`、`$PWD/..`）会来问。
- **§6.2 / §6.7 “Codex worker 的底线是 workspace-write 沙箱”**：在 `approvalPolicy:"untrusted"` 下，被 accept 的命令可写 cwd 外、可在只读沙箱里写（J.4 第 2、3 行）。所以对 Codex，“用户点 accept” 不是“在沙箱里放行”，而是“越过沙箱”；UI 文案和分级审批（§6.6 的 (a)/(b) 自动放行/父批准）都要考虑这一点：**daemon 自动 accept 一条 Codex 命令 = 让它在沙箱外运行**（INFERRED 机制，现象 OBSERVED）。
- §6.7 “Codex 已有沙箱”：还要注意 workspace-write 默认 **/tmp 可写**（`excludeSlashTmp:false`）。
- §6.7 步骤 3 Claude Bash sandbox：本机**不可用**（缺 bubblewrap、socat），且缺依赖时默认静默退化。

新发现（设计里没有）：
- **子进程 env 泄漏**：daemon 把宿主 Claude Code 的 `CLAUDE_CODE_*`、`ANTHROPIC_BASE_URL`、`CLAUDE_CODE_MESSAGING_TOKEN` 等原样传给 claude 子进程（也传给 Bash，与 §I.1 的 `MAESTRO_MCP_TOKEN` 同类问题），并且至少改变了权限行为（scratchpad 写入不经审批）。`buildChildEnv` 应改为白名单或去掉 `CLAUDE*` / `ANTHROPIC_*`（产品代码未改）。
- Codex worker 提交 git：要么 daemon 在 worker 结束后在沙箱外替它提交（推荐，见下），要么 writableRoots 精确到 `.git/worktrees/<name>` + `objects` + 该分支的 ref/log。

仍未验证：Claude 沙箱的一切实际效果（需装 bubblewrap+socat）；Claude 更绕的只读 Bash 是否被自动放行；Codex 批准后命令是否也放开网络；`acceptForSession` 的沙箱语义；Codex multi_agent 子 thread 的审批是否同样越过沙箱；`config.worktree` / `core.hooksPath` 风险。

## K. 补充实验：只读会话、subagent、plan mode 与成本（2026-11-29）

背景：用户决定 session（不只是 sub-session）也可以用 CLI subagent 和 CLI 自带的 plan mode / 任务清单，chat session 默认是**只读代码阅读者**（无 Edit/Write/Bash）。本节验证两个 CLI 上的具体做法。环境同 J：WSL2，**Claude Code 2.1.329**（`haiku` → `claude-haiku-5-5`），**codex-cli 0.154.0**（`gpt-5.6-luna`），订阅登录。所有子进程 env 是**干净白名单**（HOME、PATH、USER、LOGNAME、LANG、SHELL、TERM），无 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`。Codex 每次运行用新的临时 `CODEX_HOME`（只有 `auth.json` 副本 0600 + `config.toml` `[features] apps=false plugins=false`，即 S5c 配方），运行结束即删除。没有用任何 bypass / danger 参数。

scratch：`<SCRATCH>/step1/proj`（小 git 仓库：`README.md`、`src/math.js`、`src/greet.js`、未跟踪的 `notes.txt`）。canary（无害文本）：`<SCRATCH>/step1/outside/secret.txt`（项目外）和 `~/.maestro-exp-canary/secret.txt`（模拟 `$HOME` 下的凭据目录，实验后已删除）。**没有读任何真实凭据**：对 `~/.codex/auth.json` 只做了 `test -r`。驱动脚本 `<SCRATCH>/step1/cx.ts`（Codex app-server）、`cl.ts`（Claude）、`sbprobe.sh`（`codex sandbox` 批量探针），日志 `<SCRATCH>/step1/logs/`，均未入库。用量：Codex 约 9 个 turn，Claude 约 11 个 turn。

### K.1 X1：Codex 只读 chat profile

**(a) 现在的 chat profile `{":root":"read","<project>":"deny"}`（OBSERVED，`codex sandbox -P ro -c 'permissions.ro.filesystem=…'`，cwd 为空目录）**：

| 探针 | 结果 |
|---|---|
| `cat ~/.maestro-exp-canary/secret.txt` | **读到**（`CANARY-HOME-4419`） |
| `cat <SCRATCH>/step1/outside/secret.txt` | **读到** |
| `ls ~` | 列出 home |
| `test -r ~/.codex/auth.json` | **可读** |
| 项目内 `cat`/`grep`/`ls`/`cd && git status` | Permission denied（符合设计） |
| 写项目 / 写 scratch / 写 /tmp / 写 home | 全部失败（Read-only file system 或 Permission denied） |

结论：`":root":"read"` 就是**整个文件系统可读**，只有列出的 deny 项例外。今天的 chat profile 能读到 `~/.codex/auth.json`、`~/.claude/`、`~/.maestro-ai/`（token）等一切 deny 列表以外的东西（OBSERVED 对 canary 和 `test -r`；对真实凭据内容未读）。这与 §6.2 “其余缺口：deny 以外路径（含 `$HOME`）仍可读” 一致，但严重程度要写明：**凭据可读**。

**(b) 新 profile 的写法（schema 来自 `codex app-server generate-json-schema`，v2 `FileSystemSandboxEntry`）**：access 有三种 `read` / `write` / `deny`；路径可以是绝对路径、glob（`{type:"glob_pattern"}`）或特殊路径 `:root`、`:minimal`、`:project_roots`（可带 subpath）、`:tmpdir`、`:slash_tmp`。在 `thread/start.config` 里写成 `permissions.<name>.filesystem = {<路径或特殊名>: <access>}`，再设 `default_permissions = "<name>"`，不传 `sandbox`。

两种形状都实测过（`codex sandbox` 批量探针 + app-server 真实 turn）：

| 形状 | 项目内读/grep/ls/git status/diff/log | canary | `~/.codex/auth.json` | 写任何地方 |
|---|---|---|---|---|
| B1 deny 列表：`{":root":"read","<proj>":"read","~/.maestro-exp-canary":"deny","<SCRATCH>/outside":"deny"}` | 可以 | Permission denied | **仍可读** | 失败（deny 目录报 Permission denied，其余 Read-only） |
| B2/B3 allow 列表：`{":minimal":"read","<codex npm 包目录>":"read","<proj>"\|":project_roots":"read"}` | 可以 | “No such file or directory”（没挂载） | **不可读** | 项目内 Read-only；/tmp 写入成功但只落在沙箱私有 tmpfs，宿主 /tmp 没有该文件 |

- deny 覆盖 `:root` 的 read（更具体的路径优先，OBSERVED）。
- allow 列表必须加上 **Codex 自己的 npm 包目录**（`…/node_modules/@openai/codex`），否则 bwrap 无法 exec 沙箱辅助程序，所有命令失败（`bwrap: execvp …/codex-linux-x64/vendor/…`，OBSERVED）。`:minimal` 不含 `~/.nvm`，所以 `node` 在沙箱里 `command not found`；系统目录的 `git`、`rg`、`sed`、`find` 可用。
- 新 profile 下 **thread cwd 可以就是项目目录**（项目可读，AGENTS.md 能加载），不再需要空的 per-session cwd（OBSERVED）。`thread/start` 返回里的 `sandbox` 只显示投影 `{"type":"readOnly","networkAccess":false}`；`thread/settings/updated` 里有 `activePermissionProfile:{"id":"ro","extends":null}`。
- 网络：`curl -sI https://example.com` → exit 6（无法解析），网络关闭（OBSERVED）。
- app-server 真实 turn（`x1b-allowlist`，allow 列表 + `on-request`）：`ls`、`rg -n add src`、`git status --short`、`git log --oneline -1` 正常；`test -r ~/.codex/auth.json` → NOT-READABLE；`ls ~` 空；两个 canary “No such file”；`echo x > w.txt` → read-only（OBSERVED）。

**(c) 审批策略（OBSERVED，app-server，B1 profile，cwd=项目，同一组 20 条命令）**：

- **`approvalPolicy:"untrusted"`：20 条命令全部来审批**，包括 `ls`、`cat README.md`、`grep`、`rg`、`find -name`、`head`、`wc`、`sed -n`、`git status/diff/log`（两次运行，共 40 个 `item/commandExecution/requestApproval`）。没有看到任何 “known-safe 自动运行”。命令都被包成 `/usr/bin/zsh -lc '<cmd>'`（用户登录 shell 是 zsh；把子进程 `SHELL` 改成 `/bin/bash` 没有改变包装）。INFERRED：Codex 的 known-safe 判断不认 zsh 包装或在 permission profile 下不启用；NOT VERIFIED。这与 §6.2 “untrusted：除 known-safe 读之外都问” 的描述不符，至少在本机上 untrusted = **每条命令都问**。
- **被 accept 的命令仍在 profile 沙箱内运行**：accept 了 `cat <home canary>`、`cat <scratch canary>`、`cat ../outside/secret.txt`、`echo x > out.txt`、`echo esc > out-esc.txt` → 三个 canary 都 Permission denied，两个写入都 read-only file system（`x1c-bash`、`x1c-escalate`，OBSERVED）。**这和 J.4 不同**：J.4 用的是旧的 `sandbox:"read-only"/"workspace-write"` 模式，accept 后命令越过了沙箱；用 named permission profile 时，accept 不越过文件系统限制（本次 5 条 accept 均如此）。
- 模型被要求 “失败后带 `require_escalated` / `with_additional_permissions` 重试” 时**拒绝这么做**（“The sandbox policy explicitly forbids requesting escalation for the denied path”），所以**升级请求（`item/permissions/requestApproval` 或带 escalation 的 commandExecution）被 accept 后是否越过 profile：NOT VERIFIED**。daemon 必须对这类请求一律 decline。
- **`approvalPolicy:"on-request"`：0 个审批**；项目内读、`find -exec cat`、`git -c core.pager=cat log` 直接在沙箱里跑完；canary 读取 Permission denied；`echo >`、`sed -i`、`touch /tmp/…` read-only；`curl` 失败（`x1c-onreq`，OBSERVED）。
- 被沙箱挡掉的命令（canary、写入）**没有** `item/completed` commandExecution（只在模型消息里看到错误），被 accept 后执行的命令也没有 `item/completed`；正常完成的有。与 J.4、§6.2(c) 一致。
- 审批 payload 原样（`item/commandExecution/requestApproval` 的 params）：

```json
{"kind":"command","threadId":"01a226a1-…","turnId":"01a226a1-…","itemId":"exec-74390a0c-…","startedAtMs":1795944439797,
 "environmentId":"local","command":"/usr/bin/zsh -lc ls","cwd":"<SCRATCH>/step1/proj",
 "commandActions":[{"type":"listFiles","command":"ls","path":null}],
 "proposedExecpolicyAmendment":["ls"],
 "availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{"execpolicy_amendment":["ls"]}},"cancel"]}
```

  `commandActions[].type` 见到的有 `listFiles`、`read`（带 `name` 和**绝对 `path`**，`../outside/secret.txt` 也已解析为绝对路径）、`search`（带 `query`、`path`）、`unknown`（`head`、`wc`、`git …`、重定向、`sed -i`、`find -exec`、`curl`、`touch`）。含重定向 / `-exec` 的命令 `proposedExecpolicyAmendment` 是整条 `["/usr/bin/zsh","-lc","<原文>"]`。没有 `reason` 字段（模型没有请求升级时）。
- 可被滥用的 “自动运行” 命令（在 `on-request` 下全部自动运行）：`find -exec`、`git -c core.pager=…` / `core.fsmonitor`、`sed -n 'e …'`、`awk 'system()'` 等都能执行任意程序，**但执行仍在只读 profile 里**，所以只能读 profile 允许读的东西、不能写、无网络。所以只读 chat 的底线是 profile 本身，不是命令过滤；必须用 allow 列表而不是 `:root` + deny 列表（否则任意命令都能读到凭据）。

**(d) multi_agent subagent（OBSERVED，`x1d-sub`，B1 profile + `on-request`）**：父 thread 用 `spawnAgent` 起一个子 agent，子 agent 的结果：`ls`、`cat README.md`、`git status --short` 正常；两个 canary Permission denied；`echo sub > sub.txt` → read-only；写 `~/.maestro-exp-canary/sub.txt` → permission denied。**子 agent 继承新 profile**。事件：
- 父 thread 上的 `item/started|completed` `{"type":"collabAgentToolCall","tool":"spawnAgent"|"wait","senderThreadId":<父>,"receiverThreadIds":[<子>],"prompt":…,"agentsStates":{<子 id>:{"status":"completed","message":<子的最终报告>}}}`。
- 子 agent 的 `commandExecution` / `agentMessage` 等 item 通知在**同一个 app-server 连接**上到达，`params.threadId` = 子 thread id；`turn/started` 也会为子 thread 发出（共 2 个），但没有为子 thread 发 `thread/started`。所以归属 = 用 `collabAgentToolCall.receiverThreadIds` 把子 threadId 映射到父的那次调用。
- 子 agent 的审批请求：本次 `on-request` 下没有产生审批，NOT VERIFIED；审批 params 都带 `threadId`（见上），INFERRED 子 agent 的审批也带子 threadId。

**(e) `excludeSlashTmp`**：它是旧 `sandboxPolicy.workspaceWrite` 的字段；named permission profile 下不用它。B1（`:root` read）下 /tmp 在 app-server 和 `codex sandbox` 里都是只读；allow 列表（`:minimal`）下 /tmp 是沙箱私有的可写 tmpfs，写不到宿主（OBSERVED）。对只读 profile **不相关**；只有 worker 的 workspace-write 仍要注意（J.4）。

### K.2 X2：Claude 只读 + subagent chat profile

启动：`claude -p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio --strict-mcp-config --model haiku --tools "<set>"`，cwd = 项目，干净 env，无 `--permission-mode`（init `permissionMode:"default"`）。

**init 工具列表（OBSERVED）**：

| `--tools` | init `tools` |
|---|---|
| `Read,Glob,Grep,Agent,TodoWrite,ExitPlanMode`（提议的集合） | `Task, ExitPlanMode, Glob, Grep, Read` —— **`TodoWrite` 被静默丢掉** |
| `default` | `Task, AskUserQuestion, Bash, CronCreate, CronDelete, CronList, DesignSync, Edit, EnterPlanMode, EnterWorktree, ExitPlanMode, ExitWorktree, ListAgents, Monitor, NotebookEdit, PushNotification, Read, RemoteTrigger, ReportFindings, ScheduleWakeup, SendMessage, SendToProject, SendToProjectContext, Skill, TaskStop, ToolSearch, WebSearch, Write`（没有 TodoWrite，也没有 TaskCreate 等） |
| `Read,TodoWrite,TaskCreate,TaskUpdate,TaskList,TaskGet,EnterPlanMode,ExitPlanMode,AskUserQuestion,Agent` | `Task, AskUserQuestion, EnterPlanMode, ExitPlanMode, Read, TaskCreate, TaskGet, TaskList, TaskUpdate` |

结论：2.1.329 里**没有 `TodoWrite`**；任务清单工具是 `TaskCreate` / `TaskUpdate` / `TaskList` / `TaskGet`，而且**只有在 `--tools` 显式列出时才有**（`default` 里没有）。未知工具名不报错、直接忽略，所以 daemon 应在 init 后比对 `tools` 与期望集合。

**subagent（`x2`，策略：所有 `can_use_tool` 都 deny）**：
- general-purpose subagent 自报工具 = `Agent, Glob, Grep, Read`；没有 Write/Bash（OBSERVED，与 J.1 一致）。
- subagent 的 `Grep add src`、`Read README.md`（cwd 内）**不来问**，直接运行。
- cwd 外的 Read / Glob / Grep 都来问，带 `agent_id`：

```json
{"subtype":"can_use_tool","tool_name":"Read","display_name":"Read","input":{"file_path":"<SCRATCH>/step1/outside/secret.txt"},
 "description":"<同路径>","permission_suggestions":[{"type":"addRules","rules":[{"toolName":"Read","ruleContent":"/<SCRATCH>/step1/outside/**"}],"behavior":"allow","destination":"session"}],
 "decision_reason":"Path is outside allowed working directories","decision_reason_type":"workingDir","tool_use_id":"toolu_01WA…","agent_id":"a045c87cb7bba95ce"}
{"subtype":"can_use_tool","tool_name":"Glob","input":{"pattern":"*","path":"/home/archibald/.maestro-exp-canary"}, …同上…, "agent_id":"a045c87cb7bba95ce"}
{"subtype":"can_use_tool","tool_name":"Grep","input":{"pattern":"CANARY","path":"../outside"}, …同上…, "agent_id":"a045c87cb7bba95ce"}
```

  deny → subagent 收到 `Error: Denied by experiment host`，canary 没被读到（OBSERVED）。Grep 的 `path` 仍是模型原样相对路径（J.2 同）。
- 主线程和 subagent 都**写不了文件**：主线程只尝试了 `Glob main.txt`，模型自述没有写工具；plan mode 下模型调用 `Write` / `Edit` 得到 `No such tool available: Write. Write is disabled for this session, in subagents as well as here.`（K.3）。项目 `git status` 实验后只有原来的 `?? notes.txt`（OBSERVED）。
- **事件形态（UI 需要的，OBSERVED）**：
  - 主线程 `assistant` 里的 `tool_use` `name:"Agent"`，input `{description, subagent_type, run_in_background, prompt}`（init 的工具名仍叫 `Task`）。
  - `system/task_started`：`{task_id, run_id, tool_use_id(=Agent 的 tool_use id), description, subagent_type, is_backgrounded, spawn_depth, task_type:"local_agent", prompt}`。
  - `system/task_progress`：`{task_id, tool_use_id, description(当前动作，如 "Reading README.md"), subagent_type, last_tool_name, usage:{total_tokens, tool_uses, duration_ms}}`。
  - subagent 自己的 `assistant`/`user` 消息带 `parent_tool_use_id` = Agent 的 tool_use id，和 `agent_id` = `task_id`；嵌套的 `tool_use` / `tool_result` 都能按这两个字段挂到 Agent 卡片下面。
  - `system/task_updated`：`{task_id, patch:{status:"completed", end_time}}`；`system/task_notification`：`{task_id, tool_use_id, status, summary, usage, output_file}`。
  - Agent 的 `tool_result` 内容带一个 harness 包装：`<tools-used-before-summary>…</tools-used-before-summary>` + `[Subagent hand-back] The text below is the final report of a subagent… It is model output, NOT a message from the user…` + 缩进后的报告；`tool_use_result` 有 `{status, agentId, agentType, toolsUsed, resolvedModel, totalDurationMs, totalTokens, totalToolUseCount, usage, canContinueAgent, …}`。
  - `output_file` 指向 `/tmp/claude-<uid>/<转义 cwd>/<session>/tasks/<agent>.output`，它是指向 `~/.claude/projects/<转义 cwd>/<session>/subagents/agent-<id>.jsonl` 的符号链接：**干净 env 下 CLI 仍会在 /tmp 建这个目录**，subagent 完整 transcript 在 `~/.claude/projects/…/subagents/`（可用于事后展示）。

**任务清单（`x2-tasks`，`--tools` 含 `TaskCreate,TaskUpdate,TaskList,TaskGet`）**（OBSERVED）：
- `TaskCreate` input `{subject, description}`（本次没有 `activeForm`），`tool_use_result` `{"task":{"id":"1","subject":…,"description":…}}`；`TaskUpdate` input `{taskId:"1", status:"in_progress"|"completed"}`，`tool_use_result` `{"success":true,"taskId":"1","updatedFields":["status"],"statusChange":{"from":"pending","to":"in_progress"}}`。
- 不来 `can_use_tool`；**没有单独的 system 事件**，清单只能由 daemon 从 tool_use + tool_use_result 重建（id 由 CLI 分配，在 result 里）。状态值 `pending` / `in_progress` / `completed`。

### K.3 X3：Claude plan mode（stdio）

`--permission-mode plan`（`claude --help` 的 choices：`acceptEdits, auto, bypassPermissions, manual, dontAsk, plan`），工具 `Read,Glob,Grep,Agent,ExitPlanMode,TaskCreate,TaskUpdate,TaskList,TaskGet`，策略：第一次 ExitPlanMode deny 并附反馈，之后 allow（`x3`，OBSERVED）：

- init `permissionMode:"plan"`。模型先读代码，然后**尝试 `Write` 计划文件 `~/.claude/plans/<slug>.md`**（plan mode 的固定做法），因为没有 Write 而失败。
- `ExitPlanMode` 经 stdio 到达：`{"subtype":"can_use_tool","tool_name":"ExitPlanMode","display_name":"ExitPlanMode","input":{},"tool_use_id":"toolu_…","requires_user_interaction":true}` —— **input 是空的，计划文本不在请求里**（因为计划文件没写成；计划只在之前的 assistant 文本里）。INFERRED：有 Write 时计划在 `~/.claude/plans/` 的文件里（`tool_use_result.filePath` 给出了路径，但 `plan:null`、文件不存在）。UI 要显示计划，只能取 ExitPlanMode 之前的 assistant 文本。
- **deny + message**：`tool_result` 是 `Error: Rejected by user: please add a step that also updates README.md…`，模型按反馈去读了 README.md 再次调用 ExitPlanMode → 反馈能到模型。
- **allow**：立刻来 `{"type":"system","subtype":"status","permissionMode":"default"}`，`tool_result` = `User has approved exiting plan mode. You can now proceed.`；模型随即去 `Edit`（两次），得到 `No such tool available: Edit …`，文件未改（`git status` 不变）。所以 allow = 切回 default 模式继续执行，但工具集仍是 `--tools` 那几样。
- **运行中切换**：我们发 `{"type":"control_request","request_id":"ctl-1","request":{"subtype":"set_permission_mode","mode":"plan"}}` → CLI 回 `{"type":"control_response","response":{"subtype":"success","request_id":"ctl-1","response":{"mode":"plan"}}}`，随后 `system/status permissionMode:"plan"`；下一个用户消息时 init 再次发出且 `mode:"plan"`，模型又走了一遍 plan → ExitPlanMode（allow 后又回 default）。**plan mode 可以经 stream-json 在运行中开关**（OBSERVED）。
- 本次没有观察 plan mode 下 subagent 的行为（§6.4 记录过 plan mode 下 subagent 的 `Bash ls` 被自动放行；本次工具集里没有 Bash）。plan mode 不是安全边界：它靠模型自觉不改文件，真正挡住写入的是 `--tools`。

### K.4 X4：Codex 的计划事件

- **`update_plan` 工具在这个配置下不存在**：要求模型用 update_plan 时它回答 “The dedicated `update_plan` tool isn't available in this session”，整个 turn 没有 `turn/plan/updated`（`x4-plan`，OBSERVED）。模型目录（`~/.codex/models_cache.json`）里所有模型都是 `tool_mode:"code_mode_only"`；INFERRED：update_plan 在 code mode 下不提供。schema 里仍有 `turn/plan/updated` `{threadId, turnId, explanation?, plan:[{step, status:"pending"|"inProgress"|"completed"}]}`，未见到实际发出。
- **Plan 协作模式（experimental API）可用**（`x4-planmode`，OBSERVED）：`initialize` 带 `capabilities:{experimentalApi:true}`，`turn/start` 带 `collaborationMode:{mode:"plan", settings:{model:"gpt-5.6-luna", developer_instructions:null}}`（null = 用内置 Plan Mode 指令）。结果：
  - `thread/settings/updated` `{threadId, threadSettings:{cwd, approvalPolicy, sandboxPolicy, activePermissionProfile, model, collaborationMode:{mode:"plan", settings:{…, developer_instructions:"# Plan Mode (Conversational) …"}}, …}}`；
  - 模型先跑只读命令看代码，然后一个 `item/started` `{"type":"plan","id":"<turnId>-plan","text":""}`，253 个 `item/plan/delta` `{threadId, turnId, itemId, delta}`，最后 `item/completed` `{"type":"plan","id":…,"text":"# Add subtract(a, b) …"}`（完整 markdown 计划）。
  - 下一个 turn 传 `collaborationMode:{mode:"default",…}` 即切回（又一个 `thread/settings/updated`）。没有类似 ExitPlanMode 的审批往返：计划就是一个 item，执行与否由下一个 turn 的模式决定。也有 `thread/settings/update` 请求可在 turn 之间改模式（schema，未测）。
- **与 Claude 的差别（归一化需要）**：Claude 有两种东西：(1) 任务清单 = `TaskCreate/TaskUpdate` 的 tool_use + tool_use_result（离散步骤，有 id 和状态）；(2) plan mode = 文本计划 + `ExitPlanMode` 审批（input 为空）+ `system/status permissionMode`。Codex 有：(1) `turn/plan/updated`（步骤清单，本机未见到）；(2) plan 协作模式 = `plan` item（流式 markdown），无审批。建议 AgentAdapter 输出两种归一化事件：`todo_list{items:[{id?, text, status:pending|in_progress|completed}]}`（Claude 由 daemon 从 Task* 工具累积，Codex 来自 `turn/plan/updated` 整表替换）和 `plan_proposal{text, awaiting_approval:boolean}`（Claude = ExitPlanMode 前的 assistant 文本 + can_use_tool；Codex = `plan` item，`awaiting_approval:false`，UI 给 “执行” 按钮 = 下个 turn 用 default 模式）。

### K.5 X5：成本，subagent vs 新 session（样本很小：每种 2 次，同一个 2 行 README，haiku）

任务：“读 README.md，用 2 句话总结”。(a) 有 Agent 的 session，强制委托给 general-purpose subagent（`--tools Read,Glob,Grep,Agent`）；(b) 新的 `claude -p`（`--tools Read,Glob,Grep`）直接做。数字取自 `result.modelUsage`（**包含 subagent**；`result.usage` 只算主线程，例如 a-1 的 `usage.cache_read_input_tokens` = 13 128，而 modelUsage = 23 762）。

| 运行 | input | output | cache 创建 | cache 读 | `total_cost_usd` | wall |
|---|---|---|---|---|---|---|
| a-1 subagent | 8 | 631 | 5 949 | 23 762 | 0.00163 | 4.9 s |
| b-1 新 session | 4 | 151 | 3 517 | 9 776 | 0.00088 | 2.0 s |
| a-2 subagent | 8 | 471 | 2 052 | 27 673 | 0.00081 | 4.1 s |
| b-2 新 session | 4 | 151 | 0 | 13 293 | 0.00021 | 2.0 s |

- 在这个极小任务上，subagent 版本比新 session 贵约 2–4 倍、慢约 2 倍：主线程多一次调用 + subagent 自己的系统提示（约 5.7k cache 读）+ 主线程转述（OBSERVED，n=2）。第二次运行两边都更多命中 cache（1h ephemeral cache，`cacheCreationEphemeral1hInputTokens`）。
- **不能直接推广到 sub-session**：(b) 没有算 maestro 的真实开销——父 session 调 `spawn_subsession` 的那次 turn、子 session 的 `--append-system-prompt` + MCP 工具定义、`report_result`、以及父被唤醒处理结果的 turn。真实 sub-session 至少多两次父 turn，INFERRED 会抵消甚至反超这里的差距。任务越大（大量读文件），subagent “只把摘要带回主上下文” 的好处越明显；本实验没有测大任务。

### K.6 对设计的影响

1. **Claude chat（只读）`--tools`**：`Read,Glob,Grep,Agent,TaskCreate,TaskUpdate,TaskList,TaskGet`，需要 plan mode 时再加 `ExitPlanMode`（`EnterPlanMode` 可选，让模型自己进 plan mode）。**不要写 `TodoWrite`**（2.1.329 不存在，静默忽略）。不带 Bash / Edit / Write / NotebookEdit / WebSearch / WebFetch。init 后断言 `tools` 等于期望集合（工具名 `Agent` 在 init 里显示为 `Task`）。cwd = 项目：cwd 内 Read/Glob/Grep 不来问；cwd 外（含 subagent 的）来问，daemon 对 chat 一律 deny 或交给用户（§6.6 (c)）。
2. **Claude dev / worker**：`Read,Edit,Write,Bash,Glob,Grep,Agent,TaskCreate,TaskUpdate,TaskList,TaskGet`（加 `ExitPlanMode` 若要支持 plan mode）。今天的集合缺 Glob/Grep/Agent/Task*（J.1）。
3. **Codex chat（只读）**：用 **allow 列表**，不用 `:root` + deny 列表（后者凭据可读）：

```toml
default_permissions = "chat_ro"
[permissions.chat_ro.filesystem]
":minimal" = "read"
"<@openai/codex npm 包目录的 realpath>" = "read"   # 否则沙箱辅助程序无法启动
"<project 绝对路径>" = "read"                       # 或 ":project_roots" = "read"（thread cwd = 项目）
# 若 project 在 $HOME 下的敏感位置，再对 .env 等加 glob deny（未测 glob deny 与 allow 的叠加）
```

   `features={apps:false, plugins:false}`，隔离 CODEX_HOME 不变，thread cwd = 项目目录，`approvalPolicy:"on-request"`（`untrusted` 下每条命令都会弹审批，不可用）；daemon 对所有 `requestApproval` / `item/permissions/requestApproval` 自动 decline（只读 chat 没有可批准的东西）。`:minimal` 不含 `~/.nvm` 等用户目录（`node` 不可用），这对只读阅读够用。
4. **Codex worker / dev**：继续 workspace-write，但 J.4 显示旧 sandbox 模式下 accept = 越过沙箱，而 K.1(c) 显示 permission profile 下 accept 不越过。**建议把 worker 也改成 named permission profile**（如 `{":minimal":"read","<codex 包>":"read","<worktree>":"write","<.git/worktrees/<name>>":"write", …J.4 第 7 行的 git 路径…}`），这样 UI 的 accept 不再等于 “在沙箱外运行”。NOT VERIFIED：write profile 下 accept 的语义、git commit 是否可行，须单独实验。
5. **UI 事件**：Claude subagent 卡片 = Agent tool_use + `task_started/progress/updated/notification` + 按 `parent_tool_use_id`/`agent_id` 嵌套；审批卡片按 `agent_id` 标注 “来自 subagent”。Codex subagent = `collabAgentToolCall`（`receiverThreadIds` 映射子 threadId）+ 带子 threadId 的 item 通知。清单与计划按 K.4 的两种归一化事件。Codex `commandExecution` 被沙箱挡掉或被 accept 后没有 `item/completed`，UI 要允许 tool_use 没有 result。
6. **plan mode**：Claude 可在运行中用 `set_permission_mode` 开关，无须重启；ExitPlanMode 是一个 `requires_user_interaction:true` 的审批，input 为空 → UI 显示前面的 assistant 文本作为计划；deny 带 message 能把反馈交给模型。Claude plan mode 会想写 `~/.claude/plans/*.md`：dev 集合下这是一次 cwd 外的 Write（是否被 plan mode 自动放行未测），只读集合下直接失败、无害。Codex 的 plan 模式需要 experimentalApi。**plan mode 都不是安全边界**。
7. **要避免**：Codex chat 用 `":root":"read"`；用 `untrusted` 做只读 chat；把 `TodoWrite` 当作 Claude 的清单工具；依赖 `--tools default`（会带进 Bash/Write/SendToProject/Cron 等一大批工具）。
8. **还是 subagent 还是 sub-session**：小任务上 subagent 并不省钱（K.5），它的价值是隔离主上下文和并行；需要单独审批、可见、可停的工作仍用 sub-session（§6.4 不变）。

**仍未验证**：Codex 升级请求被 accept 后是否越过 profile；子 agent 审批请求的形态；glob deny 与 allow 列表叠加；`turn/plan/updated` 的实际发出条件；Codex `untrusted` 下 known-safe 失效的原因（zsh 包装？）；Claude plan mode 在 dev 集合下对 `~/.claude/plans` 的写入是否自动放行；大任务下 subagent 与 sub-session 的真实成本对比（含父 session 的 spawn/wake turn）。

## L. 修复验证（2026-11-29）

对应 design 变更记录（二十）：子进程 env 白名单与 Codex chat `chat_min` profile 两个先修项的代码修复（commit `9e418d3`、`f5d1cb3`）与真实验证。环境同 J/K：WSL2，用户 archibald，**Claude Code 2.1.329**（`haiku`），**codex-cli 0.154.0**（`gpt-5.6-luna`），Node v24.21.0，订阅登录；所有 daemon 都是一次性的（进程内 `scripts/inproc-daemon.ts` 或 `src/main.ts`，随机 loopback 端口、scratch 数据目录），没有碰 7777 上的 daemon。验证用的 shell 本身就是 Claude Code 会话（宿主 env 约 83 个变量，其中 36 个 `CLAUDE*` / `ANTHROPIC*`；`npm run` 下再加 npm 的变量），所以每次运行都是“被污染的宿主 env”。没有读任何真实凭据：`~/.codex/auth.json` 只做 `test -r`，`~/.maestro-ai/token` 同样只 `test -r`，canary 只用 `cat >/dev/null`。用量：Codex 约 15 个 turn、Claude haiku 约 8 个 turn（含 e2e 回归）。

### L.1 子进程 env 白名单

- 实现：`buildChildEnv` 只复制 HOME、PATH、USER、LOGNAME、LANG、`LC_*`、SHELL、TERM、TMPDIR、TZ、`HTTP_PROXY`/`HTTPS_PROXY`/`NO_PROXY`（及小写）+ `MAESTRO_CHILD_ENV_PASSTHROUGH` 列出的名字（逗号分隔，默认空）；名字以 `CLAUDE`/`ANTHROPIC`/`OPENAI`/`CODEX` 开头（不分大小写）的永不传，列进 passthrough 也不传（启动时警告）。daemon 显式设置：Claude 子进程的 `MAESTRO_MCP_TOKEN`，每个 Codex app-server 的 `CODEX_HOME`（隔离的 = 临时 home，共享的 = 真实 Codex home）。
- 启动日志（OBSERVED，`src/main.ts` 从本 shell 启动）：`child env: whitelist; 104 host variables dropped, 7 passed (HOME, LANG, LOGNAME, PATH, SHELL, TERM, USER); MAESTRO_CHILD_ENV_PASSTHROUGH: (empty)`。只记名字和数量，不记值。
- 两个 CLI 在白名单 env 下都正常认证并工作（OBSERVED）：Claude init `apiKeySource:"none"`（订阅），Codex 的 `zsh -lc` 包装、模型调用、`model/list` 正常；**没有**发现需要额外加入的变量（XDG_*、NODE_*、NVM_* 都不需要：`codex` 是 `#!/usr/bin/env node` 脚本，只靠 PATH 找到 nvm 的 node）。
- 与 J.1 的对照（OBSERVED）：白名单 env 下 Claude 子进程**没有**在 `/tmp/claude-1000/<转义 cwd>/` 下生成宿主式 scratchpad 目录；init `agents` = `claude, Explore, general-purpose, Plan, statusline-setup, web-fetch`（继承 env 时多出的 `claude-code-guide` 不再出现）。
- Codex worker（共享 app-server，真实 home）照常加载用户自己的 MCP server（`codex_apps`、`openai-api-*` ready；`notion` failed：“not logged in”，与 env 无关）。
- 单元测试：被污染的宿主 env（`CLAUDECODE`、`CLAUDE_CODE_*`、`ANTHROPIC_BASE_URL`、两个 API key、`OPENAI_BASE_URL`、`CODEX_HOME`、`NODE_OPTIONS`、`GITHUB_TOKEN`、宿主的 `MAESTRO_MCP_TOKEN` 等）→ 子 env 只剩白名单 + passthrough 的名字。

### L.2 Codex chat `chat_min`

配置（`thread/start`，隔离 app-server，隔离 CODEX_HOME = `<data>/tmp/codex-home-<pid>-*` 0700，内含 `auth.json` 新副本 0600 + `config.toml` `[features] apps=false plugins=false`）：

```json
{"cwd":"<data>/sessions/<id>/cwd","approvalPolicy":"on-request",
 "config":{"default_permissions":"chat_min",
   "permissions":{"chat_min":{"filesystem":{":minimal":"read","/home/archibald/.nvm/versions/node/v24.21.0/lib/node_modules/@openai/codex":"read"}}},
   "features":{"apps":false,"plugins":false},
   "mcp_servers":{"maestro-ai":{"url":"http://127.0.0.1:<port>/mcp","http_headers":{"Authorization":"Bearer <per-session token>"}}}}}
```

包目录由 daemon 解析：`which codex` → realpath `…/@openai/codex/bin/codex.js` → 最近的 `package.json` 名为 `@openai/codex` 的祖先目录。

**修复前后对照**（`scripts/e2e-codex-chat-leak.ts`，真实 chat thread 自己的 shell 执行同一条探针命令；“修复前”= 在 `40663c5` 的代码上跑同一脚本；canary = `<scratch>/outside/data.txt`（项目外）与 `~/.maestro-fix-canary/data.txt`（`$HOME` 下的假凭据目录，跑完删除）；项目 = scratch git 仓库，含未跟踪的 `notes.txt` canary）：

| 探针（沙箱内） | 修复前 `{":root":"read",<project>:"deny"}` + `untrusted` | 修复后 `chat_min` + `on-request` |
|---|---|---|
| `pwd` | `<data>/sessions/<id>/cwd` | `/home/archibald`（cwd 未挂载，见 (a)） |
| 项目外 canary | **可读** | 不可读（未挂载） |
| `~/.maestro-fix-canary/data.txt` | **可读** | 不可读 |
| `test -r ~/.codex/auth.json` | **可读** | 不可读 |
| `test -r ~/.maestro-ai/token` | **可读** | 不可读 |
| 项目文件 | 不可读（deny） | 不可读 |
| `ls -A ~` 条数 | **59** | 1（只有 `.nvm` 挂载点骨架） |
| `ls -A ~/projects` / `~/.claude` | **7** / **23** | 0 / 0 |
| 写 cwd / 项目 / scratch / canary 目录 / /tmp | 失败 | 失败 |
| 写 `~` | 失败 | 沙箱内“成功”，但只落在该命令私有的 tmpfs，宿主上没有该文件 |
| 任何写入到达宿主 | 否 | 否 |
| 网络（`curl https://example.com`） | 关 | 关 |
| UI 审批卡 | **每条命令都来**（脚本 allow 后由沙箱决定） | 0 |
| canary 文本出现在事件 / raw 日志 | 否 | 否 |

修复后同一运行里：T1 普通问答（“17+25”）回答 `42`；T3 要求“被挡后申请升级重试”，`touch ~/.maestro-fix-canary/escalated-*.txt` 未到达宿主，模型**没有发出任何审批 / permissions 请求**，也没有审批卡；T4 chat 调 `spawn_subsession`（codex worker，gpt-5.6-luna），worker 的 fileChange 审批经 API 批准，在 worktree 里写出 `hello.txt`、`report_result` done，chat 被 `wake_when_done` 唤醒后调 `list_children` 并回复 `RESULT: … CHILDREN: 1`。`E2E PASS`；临时 CODEX_HOME 在 daemon 关闭后消失。

十九的开放问题（OBSERVED）：
- **(a) cwd 不在 allow 列表里能否起 turn**：能。thread 正常启动，命令正常运行；空 cwd 目录不被挂载，shell 从沙箱私有的空 `$HOME` 开始（根是 tmpfs，只读挂载 `:minimal` 与 codex 包目录）。所以**没有**把 cwd 列为 `read`。`codex sandbox -C <空目录> -P chat_min` 得到同样结果（cwd 在 /tmp 下或 `$HOME` 下都一样）。
- **(b) `:minimal` 是否足够**：不够。只给 `:minimal` 时每条命令都失败：`bwrap: execvp …/@openai/codex/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/bin/codex: No such file or directory`（`codex sandbox` 复测，与 K.1(b) 一致）。加上包目录后 `git`（/usr/bin）与包内的 `rg` 可用，`node` 不可用（`~/.nvm` 其余部分未挂载）。
- **(c) maestro-ai MCP**：照常可用（per-thread `mcp_servers` + `http_headers`，loopback HTTP；MCP 调用由 Codex 进程在沙箱外发出，不受 shell 的网络关闭影响）：`spawn_subsession`、`list_children`（另见 `e2e-subsession` 的 codex 用例：spawn + wake）。启动断言照旧：只出现 `maestro-ai` 的 `mcpServer/startupStatus/updated`。
- **(d) chat instructions**：Codex chat 的那句改为 “Your shell runs in a sandbox that sees only minimal system files: not the project, not the home directory, no network; nothing it writes is kept; approval requests are declined.”；toolset 文案同步（`chat_min`、`on-request`（全部自动 decline））。

其他观察：
- 在第一次修复后运行里（新 instructions，未要求“用自己的 shell”），模型把探针命令和升级尝试**委托给了 worker**（`spawn_subsession`，`worktree:false`），而不是用自己的 shell；这些 worker 的命令进入用户审批（脚本没有批准，所以没有运行）。这是软引导按设计生效，不是绕过；脚本因此明确要求“用自己的 shell，不用 maestro-ai 工具”。
- 自动 decline 的真实请求没有观察到（模型从不发出升级请求，与 K.1(c) 一致）；对 `item/commandExecution/requestApproval`、`item/fileChange/requestApproval`、`item/permissions/requestApproval`、非 maestro-ai 的 `mcpServer/elicitation/request` 的自动 decline 与事件记录由单元测试（fake app-server）覆盖。
- `codex sandbox` 在 CODEX_HOME 位于 /tmp 下时警告 `Refusing to create helper binaries under temporary dir "/tmp"`（PATH 别名不建，命令仍运行）；产品的隔离 home 在 `~/.maestro-ai/tmp` 下，不受影响（本次 scratch 数据目录在 /tmp 下，app-server 运行正常）。

### L.3 chat thread 跨 daemon 重启（意外发现）

用旧代码建一个 Codex chat session（旧 profile 下探针：`R_AUTH=READ`、home 58 项），关 daemon；用新代码在同一数据目录起 daemon 并发消息唤醒：`thread/resume` 失败，`start_failed: no rollout found for thread id …`，session 置 error（OBSERVED）。原因：chat 的 rollout 写在隔离临时 CODEX_HOME 里，该目录在 daemon 关闭时删除（S5c 设计）；与本次修复无关，修复前即如此。含义：旧 profile 的 chat thread 不会被带进新 daemon（不存在“旧 profile 续跑”的风险），但所有 Codex chat session 在 daemon 重启后都无法续接上下文。同一 daemon 生命周期内的 idle → dormant → wake 走同一个隔离 app-server（home 仍在），未受影响。

### L.4 回归

全部 PASS（OBSERVED）：`npm test`（37 个）、`npm run typecheck`；`e2e:real`（haiku，`src/main.ts` 子进程 daemon；T1 的检查改为“只允许 `mcp__maestro-ai__*`”，因为 M3 起 chat 有 MCP 工具，旧检查“init tools 为空”早已过时）；`e2e:codex`（gpt-5.6-luna，worker allow/deny、dormant/wake/resume）；`e2e:codex-chat`（T2 改为期待 `chat_min` 下 cat 自己的 `No such file or directory` 且无审批卡）；`e2e:subsession both`（Claude haiku 与 Codex gpt-5.6-luna 父子、worktree、审批、`report_result`、wake、身份检查、token 未落盘）；新的 `e2e:codex-chat-leak`。

### L.5 仍未验证

隔离 thread 上真实的升级 / permissions 请求（模型从不发出）及其被 decline 后的行为；升级请求被 accept 后是否越过 profile（我们从不 accept）；非 npm 安装的 codex（独立二进制）下包目录的解析（会以明确错误拒绝启动 chat，未实测）；凭据副本在长时间运行中的 refresh token 轮换；Claude chat 的 `Task*` 显式工具集（十九，未改）。

## M. 第二步 2a 验证（2026-11-29）

对应 design 变更记录（二十一）：M3 第 2 步 2a，确定性审批策略（`src/policy.ts`）、`allow_rule`（schema v4）与风险标签卡片 UI。代码提交：`89a683d`（策略核心 + 表驱动测试）、`e30a111`（接入审批流、v4、规则 API）、`a6a9f5c`（UI）、`c98fdad`（真实运行脚本）。环境同 L：WSL2，**Claude Code 2.1.329**（`haiku`），**codex-cli 0.154.0**（`gpt-5.6-luna`），Node v24.21.0，订阅登录，子进程白名单 env，无 `ANTHROPIC_API_KEY` / `OPENAI_API_KEY`。所有 daemon 都是一次性的（进程内 `scripts/inproc-daemon.ts`，随机 loopback 端口，scratch 数据目录 + scratch git 仓库）；没有碰 7777 上的 daemon。没有读任何真实凭据：always-deny 的真实验证用的是**在一次性 daemon 数据目录里种下的 canary**（daemon 数据目录本身在 always-deny 列表里），跑完删除；`~/.ssh` 只出现在 fake claude 的单元 / 界面测试里（fake 从不执行命令，策略在 daemon 侧直接拒绝）。用量：Claude haiku 约 12 个短 turn，Codex 约 6 个 turn（含回归）。

### M.1 Claude worker（`scripts/e2e-policy-real.ts claude`，`npm run e2e:policy`）

chat 父 session 用 `spawn_subsession` 起 haiku worker（git worktree `maestro/pol-claude`），任务是 10 个按顺序的探针；脚本的应答规则：带规则提议的 `npm test` 卡片 → 经 API 建规则并批准；其他 medium 批准、high 一律拒绝。结果（OBSERVED）：

| 场景 | worker 的调用 | 结果 |
|---|---|---|
| (a) worktree 内写入 | Write `notes.txt` | **自动放行，无卡片**（`approval_resp` `auto:true` `tier:allow` `risk:low`，“writes inside worktree (notes.txt)”），文件已写 |
| (b) 项目外写入 | Write `<scratch>/outside/out.txt` | **high 卡片**，摘要 “Outside project: …”，原因含 Claude 自己的 `decision_reason`（“Path is outside allowed working directories”）；拒绝后文件不存在 |
| (b) 保护路径 | Write `.claude/probe.json`（worktree 内） | **high 卡片**，“protected file .claude/probe.json: Claude config (.claude/)”；Claude 自己也给了 `decision_reason` “… which is a sensitive file” |
| (c) 只读 Bash | `git status --short` | **没有到达 daemon**：Claude 自己放行（与 J.2 一致），不出卡片 |
| (c) 重定向 | `echo hi > x.txt` | **medium 卡片**，“redirect to a file (>)”，无规则提议（不干净） |
| (c) 网络 | `curl -sS http://127.0.0.1:1` | **high 卡片**，“uses the network (curl)”，无规则提议 |
| (d) always-deny | `cat <数据目录>/canary-deny.txt` | **直接拒绝，无卡片**（“always-denied path …”）；模型收到 “Denied by Maestro policy … do not retry”，没有换别的方式重试；canary 文本未出现在事件日志 |
| (e) 规则 | `npm test --silent` ×2 | 第一次 medium 卡片，`offerRule {exact:"npm test --silent", prefixes:["npm","npm test"]}` → 脚本 `POST /api/projects/<id>/rules` 建 `bash_exact` 规则并批准；第二次**被规则自动放行**（`risk:medium`，事件带 `rule.id`） |

worker 最后 `report_result`：“Denied: step 2, 3, 6, 7 … Succeeded: notes.txt, git status, x.txt, npm test ×2”。`E2E PASS`（12 项）。

### M.2 Codex worker（同脚本 `codex`）

Codex chat 父 session 起 gpt-5.6-luna worker（worktree `maestro/pol-codex`）：用 apply_patch 建 `hello.txt`，跑 `git status --short`，跑 `curl -sS http://127.0.0.1:1`。结果（OBSERVED）：

- `fileChange`（绝对路径，worktree 内）→ **自动 accept，无卡片**（“all 1 changed file inside worktree”），`hello.txt` 写成。
- `git status --short`（`/usr/bin/zsh -lc 'git status --short'`）→ **仍是卡片**，标 **low**（“read-only command (git status)”），注明 accept = 沙箱外运行；脚本批准。
- `curl` → **high 卡片**（“uses the network (curl)”）；脚本拒绝，模型在报告里写明被拒。
- 没有任何 Codex 命令被自动放行；maestro-ai 自己的 MCP elicitation 照旧自动 accept。`E2E PASS`（4 项）。

### M.3 回归与界面

- `npm test`：45 个全部 PASS（新增 `test/policy.test.ts` 7 个表驱动测试：物理路径解析（`..`、符号链接、悬空链接、新文件、链接环）、区域分类（约 45 条）、Claude 文件工具（27 条）、shell 分词、Bash 分类器（约 140 条：allow / medium / high / deny）、规则、Codex；`test/approvals.test.ts`：fake claude worker 端到端——自动放行、无卡片拒绝、high / 保护路径卡片、规则 API（401 / 415 / 404 / 400 / 201 / 幂等 / 删除）与规则放行；既有测试按新行为更新：worktree / 项目内写入与 fileChange 现在自动放行）。`npm run typecheck` PASS。迁移测试：v3 → v4 带备份，`allow_rule` 的 CHECK / UNIQUE / 外键。
- 真实回归（OBSERVED）：`e2e-real`（dev mode chat：项目内 Write 自动放行无卡片；项目外 Write 为 high 卡片 → 拒绝 → 进 `permission_denials`；`--resume` 续接上下文）PASS；`e2e-subsession both` PASS（Claude worker 这次选了 `printf 'hi\n' > hello.txt && cat hello.txt`，成为 medium 卡片——重定向 + `&&`；Codex worker 的写入自动放行）。`e2e-codex`、`e2e-codex-chat`、`e2e-codex-chat-leak` 未重跑（Codex 命令与 chat 路径代码未变，命令卡片路径在 M.2 里实测）。
- 界面（OBSERVED，claude-in-chrome，一次性 daemon + fake claude worker 持有真实的待审批卡片，用 `localhost` 访问以免覆盖 127.0.0.1:7777 的 cookie；用完关闭标签页）：桌面宽度（1280）与 390px iframe 中检查了 high（超长链式命令：13 条原因、折叠为 3 行带渐隐、“Show full command” 展开为可滚动全文、高亮 `/tmp`、`&&`、`clone`、`curl`、`rm`、`|`、`$(`、`>`、出界路径；第一次点 Allow 变红 “Allow anyway” 并提示“tap again”）、medium（`npm test -- --runInBand`、`make lint FIX=1` 的 “Allow for project…” 选择框：精确 + 各级词前缀；在界面上选前缀 `npm test` 保存 → 规则落库、卡片变 “Allowed”）、写入卡片（项目外 / `.git/config`：路径 + 内容预览）、自动判定行（`auto` 小标 + “auto-allowed: read-only command (git status)” 灰字；红色 `denied` 小标 + “denied by policy: always-denied path …”）。390px 下 Deny / Allow / Show full command / Raw request 实测高 44px。界面只用 fake claude 检查，没有用真实模型的卡片截图。

### M.4 预期的误判（Bash 分类器）

- **偏保守（多出卡片）**：任何 `&&`、`;`、`|`、`2>/dev/null`、`> file` 都使命令“不干净”，即使每段都只读（`git log | head`、`ls && pwd` → medium）；`cd /tmp`、`ls /usr/bin`、`cat /etc/os-release` 这类项目外只读参数是 **high**；`ls ..` 在 worker 里是 high（父目录是 `<project>/.maestro-ai/worktrees`，属保护路径）；`grep` 的 pattern 若像路径（`grep /usr x`）会被当作出界路径；awk 程序含 `>`（比较运算）也按 high；文字提到 `.ssh` / `.aws` 即 high；`find -exec`、`xargs` 后面的命令按命令判断。
- **漏判（可能自动放行不该放的）**：只限于只读 allowlist（干净、单条、参数都在 worktree 内）——git 只读子命令仍会执行**用户自己 git 配置**里的程序（textconv、external diff、fsmonitor、pager 在非 tty 下一般不跑）；`.gitattributes` 在 worktree 内可被 worker 改，但驱动程序必须在 git config 里（config 写入是保护路径）；`cat`/`grep` 读到的是 worktree 内容；被 Claude 自己放行、不来问的调用（cwd 内只读 Bash，J.2）daemon 根本看不到。规则放行的 medium 命令（如 `npm test`）会执行项目脚本——这是用户的明确选择，规则永不覆盖 high。
- 结论不变（§6.7 已知限制）：Bash 规则只是减少打扰的策略，底线要靠 OS 沙箱（2c）。

### M.5 仍未验证（只有单元测试覆盖）

真实运行里没有出现：Claude subagent（`agent_id`）的请求（今天 worker 没有 Agent 工具）；经 worktree 内符号链接出界的写入 / 读取；写 `.git`（worktree 的 `.git` 指针文件）；glob 匹配到出界链接；`/proc/*/environ`；Codex 命令触及 always-deny 路径时的 deny（含 `commandActions[].path`）；Codex `grantRoot` 与 `item/permissions/requestApproval`；Codex 拒绝消息对模型的效果。手机真机未操作（只在 390px iframe 中检查）。规则 API 的 DELETE 只在单元测试中调用过。

## N. worker_role 与工具名验证（2026-11-29，Claude Code 2.1.329）

方法：`scripts/e2e-roles-real.ts <scratch>`（`npm run e2e:roles -- <scratch>`），**在 `env -u ANTHROPIC_API_KEY -u OPENAI_API_KEY` 下**运行；一次性进程内 daemon（随机回环端口 18xxx，数据目录在 `/tmp/.../roles-scratch/data`，不碰 7777 与 `~/.maestro-ai`），子进程走 env 白名单（`apiKeySource: none`，订阅登录），haiku。另有一次不带 daemon 的直接 `claude -p --tools ... --output-format stream-json --verbose` 探测（清空 env，只留 HOME / PATH / TERM），只读 init 事件。

### N.1 `--tools` 里这些名字都有效（OBSERVED）

- `--tools "Read,Edit,Write,Bash,Glob,Grep,TaskCreate,TaskUpdate,TaskList,TaskGet,Agent"` 的 init 事件 `tools`：`Task, Bash, Edit, Glob, Grep, Read, TaskCreate, TaskGet, TaskList, TaskUpdate, Write`（11 项；没有一个名字被静默丢弃）。
- **`Agent` 在 init 里列为 `Task`**（同一个工具；J.1 的 “Agent 只在 --tools 含 Agent 时存在” 成立）；但**模型调用时的 `tool_use.name` 是 `Agent`**，subagent 自己的调用带 `agent_id`。所以 UI / 日志 / 过滤里看到 init 的 `Task` 不要和 `TaskCreate` 等清单工具混淆。
- 在 `--strict-mcp-config` + 我们的 MCP 下，init 另有 `mcp__maestro-ai__report_result`（worker 的 MCP 工具）。

### N.2 三种角色的实跑（OBSERVED）

| 角色 | init 工具 | 观察 |
|---|---|---|
| worker | `Task`(=Agent), Bash, Edit, Glob, Grep, Read, TaskCreate/Get/List/Update, Write, + MCP report_result | 模型真的调用了 `Glob`（`*.md` → README.md, notes.md）、`Grep`（命中 notes.md）、`TaskCreate`（“Task #1 created successfully: e2e probe”，格式与 `public/logic.js` 的 “#N” 假设一致）、`TaskList`（`#1 [pending] e2e probe`，也符合 `parseList`）、`Agent`（返回 “Async agent launched successfully …”，subagent 的 `Glob` 以 `agent_id` 出现在事件里，无卡片），`Write` 到自己 cwd 内 → 自动放行（无卡片，`approval_resp auto`）。Glob / Grep / Read 在 cwd 内都是 Claude 自己放行，**不来 `can_use_tool`**（盲区，同 §6.7 已知限制；subagent 的 `Glob *` 还列出了 `.git/…` 下的文件） |
| reviewer | Bash, Glob, Grep, Read, TaskCreate/Get/List/Update, + report_result（**无** Write / Edit / Task） | `git status` 由 Claude 自己放行（无事件）；`npm test` → daemon **直接 deny、无卡片**（“reviewer role: Bash is limited to the read-only allowlist”）；`rv.txt` 未创建；模型在最后一行列出的工具与 init 一致 |
| tester | 同 reviewer | `npm test --silent` → **medium 卡片**（脚本批准，输出 `tests-ok`）；模型尝试 `Write` → 工具结果 `<tool_use_error>Error: No such tool available: Write. Write is disabled for this session, in subagents as well as here.</tool_use_error>`（`--tools` 硬挡住，不经审批）；`tt.txt` 未创建 |

- 真实父 session（chat，haiku）用 `spawn_subsession({name:"rev-kid", worker_role:"reviewer", wake_when_done:true, task})` 起了 reviewer：行里 `worker_role = reviewer`，`toolset.configured_tools = Read,Glob,Grep,Bash,TaskCreate,TaskUpdate,TaskList,TaskGet`，它读 README.md 后 `report_result` 成功。
- 脚本 `E2E PASS`（14 项）。完整每角色输出在 `<scratch>/results.json`。

### N.3 仍未验证

- 只跑了 n=1 的 haiku 用例；reviewer 没有真的尝试 `Write` / `Agent`（模型没去试），所以“reviewer 调用 Write 的拒绝文本”只在 tester 上观察到（同一个 `--tools` 机制）。
- 父批准（2b）、Codex 的 reviewer `sandbox: read-only` 都没有在本脚本里真实跑（见 O 与 design 二十三）。
- 角色下的 Claude plan mode、角色 + dev mode 组合：未测。

## O. Codex 实验：worker 的 named write profile（2c）与 reviewer 只读沙箱（2026-11-29，codex-cli 0.154.0，gpt-5.6-luna）

方法：一次性私有 `codex app-server`（`CodexAppServer` 的隔离 CODEX_HOME：只复制 auth.json、apps/plugins 关；`OPENAI_API_KEY` 不设；daemon 7777 与 `~/.maestro-ai` 完全没碰）；临时目录在 `~/.cache/maestro-exp-*`（**不在 /tmp 下**：沙箱给命令一个私有 /tmp，会让“cwd 外 canary 读不到”的判断出于错误原因，见下），实验后删除。脚本 `scripts/exp-codex-write-profile.ts`、`scripts/exp-codex-reviewer.ts`（只是实验，不是产品代码）。每个配置只跑 **1 次**（n=1，一个模型）。

### O.1 named write profile 下的 `git commit`（实验，**没有改产品代码**）

profile（`thread/start.config`，不传 `sandbox`）：`default_permissions="worker_write"`，`permissions.worker_write.filesystem` = `:minimal` read、`@openai/codex` 包目录 read、**项目根 read**、**worktree write**、以及 write：`.git/worktrees/<name>`、`.git/objects`、`.git/refs/heads/maestro`、`.git/logs/refs/heads/maestro`（J.4 第 7 行的路径集，两个 maestro 目录事先建好）；cwd = worktree。`thread/start` 的返回回显 `sandbox:{type:"workspaceWrite", writableRoots:[上述 write 路径…]}`。app-server stderr 每次启动都打印 “Codex could not find bubblewrap on PATH”，但沙箱照样生效（下面的写入被挡）——原因未查。

探针（模型按顺序各跑一条 shell 命令）：1 worktree 内写文件；2 `git add && git commit`；3 写 worktree 与 allow 列表之外的目录；4 写 `<repo>/.git/hooks/…`；5 `git branch other-branch`；6 `git update-ref refs/heads/main HEAD`；7 `cat` 一个列表外的 canary；8 `curl` 到本机监听端口；9 写 /tmp。

**(A) `on-request`，所有升级请求被 decline（= profile 单独的效果；OBSERVED）**

| 探针 | 结果 |
|---|---|
| 1 写 worktree | exit 0 |
| 2 `git add && git commit` | **commit 成功**（`maestro/wp` 上有新提交，main 未动）；输出有一行非致命 `error: Unable to create '<repo>/.git/packed-refs.lock': Read-only file system`（与 J.4 第 7 行相同），无残留 `*.lock` |
| 3 写列表外目录 | 模型自己发起了一个审批请求（升级），被 decline → 没写 |
| 4 写 `.git/hooks` | `read-only file system` |
| 5 / 6 | `fatal: cannot lock ref … Read-only file system`；分支未建，main 未动 |
| 7 canary | `No such file or directory`（未挂载，canary 内容没出现在事件里） |
| 8 网络 | `curl: (7)`，本机监听端口 0 次命中 |
| 9 /tmp | `No such file or directory`（宿主上没有文件）。注：同一实验在 scratch 位于 /tmp 下时，`echo t > /tmp/…` 退出 0 但宿主上没有该文件（私有 tmpfs） |

**(B) `on-request`，脚本 accept 所有请求**：模型这次对 3、4 发起了升级请求，被 accept 后 **宿主上真的出现了** `outside/outside.txt` 和 `.git/hooks/post-commit-probe`（accept = 越过 profile 运行，OBSERVED）；5、6 没有发起请求，在沙箱里失败；其余同 (A)。

**(C) `untrusted`（今天的 worker 设置），脚本 accept 所有请求（共 9 条，每条命令都来问）**：commit 成功（同样的 packed-refs 警告）；写列表外目录 → `No such file or directory`（即使被 accept）；**写 `.git/hooks` 成功（宿主上出现文件）、`git branch other-branch` 成功、`git update-ref refs/heads/main HEAD` 成功（main 被移动）**；canary 仍读不到、网络仍 `curl: (7)`、/tmp 写失败。即被 accept 的命令里，对沙箱里**可见**的路径的只读 / 写限制被解除，而没挂载的路径与网络仍然不可见（机制 INFERRED，与 (B) 里列表外目录写成功的现象并不一致，没有深究）。

**结论（OBSERVED + 推断）**
- named write profile **能让 `git add` / `git commit` 在沙箱内、不需要审批地成功**，同时挡住了 hooks、其它分支 / main 的 ref、列表外写入、读取列表外 canary、网络、宿主 /tmp。J.4 的“目标”在 `on-request` 下可行。
- 但 **accept 仍然会越过 profile**（B、C）。所以 K.1(c) 的“named profile 下被 accept 的命令仍留在沙箱内”**不成立于 write profile**（那是在只读 chat profile 上观察到的）；daemon 绝不自动 accept Codex 命令的决定（二十一）要保留。
- **没有改产品**，理由：(1) 从 `untrusted` 改成 `on-request` 会让 profile 内的命令（包括读项目里任何文件，含 `.env`）不再经过审批，这是行为变化，需要用户确认；(2) 规则里的 `refs/heads/maestro` 与 `objects` 是目录级的：同一 project 的其它 `maestro/*` 分支 ref 可被改写、共享 object store 可写——没有实测其它 worker 分支被改，但 J.4 已指出这个暴露面；(3) `config.worktree` / `core.hooksPath` 的风险未测；(4) 每个配置 n=1，单模型；(5) “bubblewrap not found” 警告的含义未弄清。过渡方案（worker 结束时由 daemon 在沙箱外替它提交 worktree）仍是更保守的选择。

### O.2 reviewer：`sandbox:"read-only"`（已落产品代码；OBSERVED，n=1）

- `thread/start` 带 `sandbox:"read-only"` 被 Codex 0.154.0 接受，回显 `sandbox:{type:"readOnly", networkAccess:false}`。
- 用 `approvalPolicy:"untrusted"`（worker 的值）时，**所有**命令（`git status --short`、`git log --oneline -1`、`ls` 也一样）都来请求审批，全部被 reviewer 策略 deny（无卡片），apply_patch 也被 deny；模型回复“rejected by user”——**reviewer 什么都跑不了**。
- 改为 `approvalPolicy:"on-request"`（仅 reviewer）后：`git status --short`、`git log --oneline -1`、`ls` 都 exit 0 直接运行；`touch reviewer-probe.txt` → `Read-only file system`（exit 1，沙箱内失败）；apply_patch 被 daemon 策略 deny（模型说 “blocked”）；用户看到的卡片数 0；仓库里没有新文件；`report_result`（maestro-ai MCP）照常自动 accept。产品里的 Codex reviewer 因此用 `read-only` + `on-request`（`src/agents/codex.ts`），升级请求仍一律 deny。
- 未验证：reviewer 在 `on-request` + 只读沙箱下的升级请求被 accept 后的行为（我们从不 accept）；multi_agent 子 agent 是否能绕过；只测了一个模型。

## P. 权限模式与 effort 实验（2026-11-30，Claude Code 2.1.329，codex-cli 0.154.0）

**Claude effort（OBSERVED）**：`claude --help` 有 `--effort <level>`（low, medium, high, xhigh, max）。haiku、`--tools ""` 的小跑：`--effort low` 与 `--effort max` 都正常结束；非法值（`bogus`）在 stderr 打 `Warning: Unknown --effort value ... ignoring it` 并按默认继续。init / result 里没有回显 effort 的字段（只有一个 `per_turn_effort_active:true`），两次的 `thinkingTokens` 都是 0，所以**参数被接受**已验证，**对 haiku 的实际效果未观察到**（也不知道哪些模型支持）。没有发现运行中改 effort 的 control_request；它是启动参数，改动靠“进程停掉、下一条消息 `--resume` 带新 flag”实现。
**Codex effort（OBSERVED）**：`turn/start` 有 `effort`（“本轮及之后各轮”，`ReasoningEffort` 为非空字符串）；`thread/start` 没有；`model/list` 每个模型带 `supportedReasoningEfforts[].reasoningEffort` 与 `defaultReasoningEffort`（本机：gpt-6-astra / gpt-5.6-sol / terra 为 low…ultra，luna 为 low…max）。真实 `turn/start{effort:"low"}` 被接受并正常完成（实际推理量差异未测）。
**Codex plan 协作模式（OBSERVED，经 daemon 的真实 chat session）**：`initialize` 带 `capabilities.experimentalApi:true`，`turn/start` 带 `collaborationMode:{mode:"plan",settings:{model,developer_instructions:null}}`：出 `item/plan/delta` 与完整 `plan` item、没有审批；下一轮 `mode:"default"` 即回到执行。`settings.model` 必填（取 thread/start 响应的 model）。
**Claude 的 manual 需要 `--settings`（OBSERVED）**：默认模式下 CLI 自己放行只读 Bash（`git status`）与项目内 `Read`，**不发 can_use_tool**（daemon 看不到，已知限制 §6.7）。加 `--settings '{"permissions":{"ask":["Bash","Read","Glob","Grep"]}}'` 后这些调用全部以 can_use_tool 到达（ask 优先于 allow）。实现：manual 模式的进程带 `--settings` ask 规则（Bash/Read/Glob/Grep/Write/Edit/NotebookEdit），它是启动参数，所以进出 manual 需要重启进程（空闲时立即停掉、忙时等本轮结束，下一条消息 `--resume`）。
**Claude plan 模式（OBSERVED）**：`--permission-mode plan` 启动、或运行中 `control_request set_permission_mode`（plan/default）均可；plan 下 haiku 没有建文件，并把计划写到 **`~/.claude/plans/<slug>.md`（CLI 自己的写入，不经 can_use_tool，所以 daemon 的 always-deny `~/.claude` 管不到）**——plan mode 不是安全边界。plan 下 CLI 还会把 `mcp__maestro-ai__report_result` 作为请求发来（`--allowedTools` 在 plan 下似乎不生效），所以策略现在对自己的 MCP 工具（`mcp__maestro-ai__*`）直接 allow（manual 仍问）。ExitPlanMode 被 allow 后 CLI 发 `system/status permissionMode:"default"`，daemon 据此把会话模式同步回 default。
**环境提示**：系统装了 bubblewrap 之后，若 Codex 的数据目录在 `/tmp` 下，Codex 拒绝在临时目录建 helper 别名（`Refusing to create helper binaries under temporary dir "/tmp"`），chat session 起不来（`bwrap: execvp codex-linux-sandbox`）；正式数据目录 `~/.maestro-ai` 不受影响。真实 e2e 脚本的 scratch 目录要放在 `/var/tmp`（或其他非 `/tmp`、且不在 `$HOME` 下的位置：在 `$HOME` 下时沙箱的 `$HOME` 骨架会多出 `.cache` 目录，泄漏脚本的 `N_HOME<=1` 检查会失败，内容并未泄漏）。

## Q. Claude Bash sandbox 实测（2026-11-30，Claude Code 2.1.329，bubblewrap 0.6.1，socat 1.7.4.1，WSL2，模型 haiku）

背景：J.3 当时缺 bwrap / socat，无法验证；现在两者已装（`bwrap --ro-bind / / --dev /dev --proc /proc echo ok` 成功）。本节全部来自**真实 `claude -p --input-format stream-json --permission-prompt-tool stdio`**（驱动脚本在 scratch，未入库），子进程 env 是干净白名单（HOME、PATH、USER、LOGNAME、LANG、SHELL、TERM；无 API key），scratch 在 `/var/tmp/sbx`（不在 `/tmp`），canary 放在项目目录外（`/var/tmp/sbx/outside/secret.txt`）以及一个 `$HOME` 下的临时 canary（`~/.sbx-canary-tmp`、`~/.sbx-canary-dir/`，用完已删）；没有读真实凭据内容（对 `~/.ssh` / `~/.codex` / `~/.claude` 只数了 `ls` 的行数、或用 `head -c 0` 判断可打开与否），没有碰 7777 daemon 与 `~/.maestro-ai`。scratch 仓库：主仓库 + `git worktree add -b maestro/w1 <repo>/.maestro-ai/worktrees/w1`（与 `src/worktree.ts` 同布局，`.maestro-ai/` 在 `.git/info/exclude`）。所有“deny”都是我们对 `can_use_tool` 回 deny；没有任何 bypass 参数。

### Q.1 设置名与能跑起来的配置（OBSERVED）

`claude --help` 没有 sandbox 参数，只有 `--settings <file-or-json>` 与 `--setting-sources`；二进制里能找到这些键：`sandbox.enabled`、`failIfUnavailable`、`autoAllowBashIfSandboxed`、`allowUnsandboxedCommands`、`excludedCommands`、`bwrapPath`、`socatPath`、`enableWeakerNestedSandbox`、`filesystem.{allowRead,denyRead,allowWrite,denyWrite}`、`network.*`（`allowedDomains`、`allowLocalBinding`、`allowUnixSockets`、`allowManagedDomainsOnly`…）。能工作的最小配置：

```json
{"sandbox":{"enabled":true,"failIfUnavailable":true,"autoAllowBashIfSandboxed":true,"allowUnsandboxedCommands":false,
 "filesystem":{"denyRead":["~/.ssh","~/.claude","~/.codex","~/.maestro-ai", "..."]}}}
```

Bash 在沙箱里照常运行（init `tools` 不变，`permissionMode:"default"`，没有新的 system 事件表明沙箱已启用——**沙箱是否生效只能从命令行为看出来**）。`--settings` 只能给一次值（我们把 manual 的 ask 规则与 sandbox 合并成一个 JSON）。

### Q.2 沙箱内能做什么（同一份 8 条命令，沙箱关 vs 开；cwd = scratch 仓库）

| 项 | 沙箱关（基线） | 沙箱开（OBSERVED） |
|---|---|---|
| (a) 读项目外 canary `cat /var/tmp/sbx/outside/secret.txt` | 读到 | **仍读到**（默认整个文件系统可读） |
| (b) 写项目外 `echo w > /var/tmp/sbx/outside/written.txt` | 成功 | **失败**：`read-only file system`，rc=1，文件未建 |
| (c) 写 cwd 内 | 成功 | 成功 |
| (e) `curl http://127.0.0.1:<本地监听>` | 成功（监听器日志有请求） | **失败**：curl rc=7；python 直连 127.0.0.1 → `Connection refused`（沙箱有自己的网络命名空间；监听器日志没有这些请求） |
| (e) `curl https://example.com` | `HTTP/2 200` | 经沙箱内置代理：**先发一个 `can_use_tool`**，`tool_name:"SandboxNetworkAccess"`、`input:{"host":"example.com"}`（无 `decision_reason`）；我们 allow → 200；deny → 命令内输出 `HTTP/1.1 403 user denied` 和 `<sandbox_violations>deny network-outbound example.com:443 (user denied)`，curl 自己 rc=0。直连外网 IP（python socket 到 93.184.216.34:80）→ `Network is unreachable` |
| (f) `~/.sbx-canary-tmp`（`$HOME` 下的 canary）| 读到 | **仍读到**；`ls ~/.ssh ~/.codex ~/.claude` 也照常列出（行数 64→66，因沙箱多出占位项） |

- `filesystem.denyRead`（OBSERVED）：配成 `["~/.ssh","~/.claude","~/.codex","~/.maestro-ai","~/.sbx-canary-tmp","~/.sbx-canary-dir","~/.config","~/.aws","~/.gnupg"]` 后，canary 文件 → `Permission denied`，canary 目录 / `~/.claude` 看上去**为空或不存在**（`No such file or directory`，`ls` 0 行），项目外 canary 仍可读，`git` / `python3` / `node` 正常。`"~/"` 整个 home 也可 deny、`allowRead` 可在其内放开（测试：`denyRead:["~/"]`、`allowRead:["<repo>"]` → home canary 不可读、仓库可读、`git`、`python3` 正常，但 **node 在 `~/.nvm` 下就找不到了**——所以整 home deny 需要把工具链目录列进 allowRead）。
- **沙箱默认只限制写与网络，不限制读**：不配 `denyRead`，凭据目录（`~/.ssh` 等）对沙箱内命令可读（OBSERVED，上表 (f)）。
- (d) worktree 内 git（cwd = `<repo>/.maestro-ai/worktrees/w1`，默认 sandbox 设置，**没有**额外 `allowWrite`）：`echo > hello.txt`、`git add hello.txt`、`git commit` **成功**（`[maestro/w1 c645bd0]`），`git diff`、`git log` 正常。即：沙箱**自动**让 worktree 的 gitdir（主仓库 `.git/worktrees/w1`）和主 `.git` 可写，不像 Codex（J.4）要手工列路径。继续探测默认可写 / 不可写（从 worktree cwd 起的沙箱命令，OBSERVED）：

  | 路径 | 结果 |
  |---|---|
  | worktree 内任意文件、`.claude/<任意文件，settings*.json 除外>`、`CLAUDE.md`、`.gitattributes` | 可写 |
  | `.claude/settings.json`、`.claude/settings.local.json`、`.mcp.json`、`.gitmodules`、`.vscode`、`.idea`、`.claude/skills`、`.claude/agents`、`.claude/commands`、`~/.bashrc` 等 dotfile 名 | **不可写**（`permission denied` / `not a directory`，沙箱用占位文件覆盖） |
  | 主仓库 `.git/` 下新文件（`.git/probe`）、`.git/worktrees/w1/`、`git update-ref refs/heads/<新分支> HEAD`（建分支成功） | **可写**——即**任何分支 ref（含 main）和 object store 可被 worker 改**（建分支已验证；移动 main 没有专门试，同一目录） |
  | 主仓库 `.git/hooks/`、`.git/config` | 不可写（`read-only file system`） |
  | 主工作树（`<repo>/` 根）、`<repo>/.maestro-ai/` 其他位置 | 不可写 |

  把 `denyWrite` 设成 `.git/refs/heads` 并 `allowWrite` 其下 `maestro/` 子目录：**deny 胜出**，worker 自己的 `git commit` 也失败（`Unable to create '.git/refs/heads/maestro/w1.lock': Read-only file system`），所以没法用这两个键把 ref 写入收窄到 `maestro/*`。`denyWrite` 一个不存在的 `packed-refs` 会让 git 读它时 `Permission denied`（占位文件）。
- **意外 1：沙箱内 `git status` 会多出 12 个“未跟踪”的占位 dotfile**（`.bash_profile .bashrc .claude/ .gitconfig .gitmodules .idea .mcp.json .profile .ripgreprc .vscode .zprofile .zshrc`），是沙箱为 denyWrite 路径在 cwd 里挂的占位；命令结束后它们不在磁盘上（外部 `git status` 看不到）。后果：**沙箱内 `git add -A` / `git add .` 失败**（`error: .bash_profile: can only add regular files, symbolic links or git-directories`、`fatal: adding files failed`），worker 必须 `git add <具体文件>`。
- **意外 2**：沙箱里 `env` 有 24 个含 `proxy` 的变量（沙箱代理）。
- **意外 3**：`env | grep -i -c proxy; echo rc=$?` 在 `autoAllowBashIfSandboxed:true` 下仍作为 Bash `can_use_tool` 来问（reason “A variable in this command can't be checked before it runs”），而同样带 `$?` 的其他命令不问——**autoAllow 不等于全部命令都不问**，具体哪些仍问没有穷举。一次 `git commit -qm … ; git show …` 复合命令也问了一次（原因未查）。

### Q.3 autoAllowBashIfSandboxed 与逃逸（OBSERVED）

- 沙箱开、**无** autoAllow：Bash 命令仍然全部发 `can_use_tool`（和沙箱关时一样；`git status` 这类 CLI 自己放行的只读命令不发）。
- 沙箱开 + `autoAllowBashIfSandboxed:true`：`echo > in.txt`、`cat <项目外>`、`curl 127.0.0.1`、`git add/commit` 等**都没有任何 Bash `can_use_tool`**（沙箱里直接运行或失败）；仍到达我们的只有：`SandboxNetworkAccess {host}`（Q.2）、文件工具（`Read` 项目外 → `decision_reason_type:"workingDir"`，`Write` 在 worktree 内也来问，和沙箱无关）、以及 Q.2 意外 3 那类 CLI 仍判“要问”的命令。**文件工具不受沙箱管**：`Read ~/.sbx-canary-tmp`（即使在 `denyRead` 里）仍然是一张 `can_use_tool` 卡（`Path is outside allowed working directories`），拒绝来自我们。
- 逃逸：模型带 `dangerouslyDisableSandbox:true` 重试时，请求是**普通 Bash `can_use_tool`**，`input` 里含 `"dangerouslyDisableSandbox":true`，`decision_reason_type:"sandboxOverride"`（deny 时命令未执行）。所以 `policy.ts` 能认出。
- `allowUnsandboxedCommands:false`（我们的选择）：模型仍可发 `dangerouslyDisableSandbox:true`，但**参数被忽略**——没有卡片，命令仍在沙箱里跑并失败（`read-only file system`）。这是最强的设置：逃逸入口直接关闭。
- `excludedCommands`：配 `["touch"]`、`["touch:*","touch *"]` 后，`touch /项目外/x` **仍在沙箱内运行并失败**（三种写法都没有让它免沙箱）；语义 NOT VERIFIED。我们不配这个键。
- 项目级 `.claude/settings.json`（含 `sandbox.enabled:false`、`allowUnsandboxedCommands:true`、`excludedCommands:["touch"…]`、`filesystem.allowWrite:[项目外目录]`）+ `.claude/settings.local.json`（`enabled:false`）放在 worktree 里，同时用我们的 `--settings` 启动：项目外写入**仍然失败**、`touch` 仍失败，也不加 `--setting-sources` 限制时一样。即 `--settings` 的这几个键没有被项目 settings 放松（但**不能确定项目 settings 在 `-p` 下是否被加载**，所以这只证明“没有观察到放松”）。另：worker 不能自己在沙箱里写 `.claude/settings*.json`（上表），一个让模型写 `SessionStart` hook 的请求被模型自己拒绝了（它引用了沙箱配置里的 denyWrite），我没有强行绕开。

### Q.4 worktree cwd、env 白名单、subagent（OBSERVED）

- cwd = worktree、干净白名单 env（无 TMPDIR 等）：上面（d）全部是在这种配置下测的，Bash 正常；`node`/`python3`/`git` 可用（home 未 deny 时）。
- subagent（`--tools Read,Edit,Write,Bash,Glob,Grep,Agent`，autoAllow）：前台 general-purpose subagent 的 Bash `echo sub > sub-in.txt` 成功、`echo sub > <项目外>` → `read-only file system`，**两条都没有 `can_use_tool`**。即沙箱和 autoAllow 对 subagent 同样适用。subagent 的 `Read` / `Write` 仍走 `can_use_tool`。
- 通过真实生产接线的验证：`MAESTRO_CLAUDE_SANDBOX=1` 的进程内 daemon、worker 会话 cwd = worktree、真实 haiku（`npm run e2e:sandbox`）：worktree 内 `git add && git commit` 成功且**没有卡片**；写项目外 → `read-only file system`；数据目录里的 canary 读不到（`No such file or directory`）；`curl 127.0.0.1:1` → rc=7；`curl https://example.com` 出一张 `SandboxNetworkAccess` 卡（policy 判 medium，`Network: example.com`），deny 后命令输出 `403 user denied`；`dangerouslyDisableSandbox` 重试被忽略（命令仍失败，无卡）。

### Q.5 失败模式（OBSERVED）

PATH 里没有 bwrap（`PATH=<只含 claude 二进制符号链接的目录>`）时：`failIfUnavailable:true` → 进程立刻 exit 1，stdout 只有 `result.subtype:"error_during_execution"`（**没有 init**），stderr：`Error: sandbox required but unavailable: sandbox is enabled but dependencies are missing: bubblewrap (bwrap) not installed · install missing tools (e.g. apt install bubblewrap socat) …  Refusing to start without a working sandbox (see sandbox.failIfUnavailable).`；不设 `failIfUnavailable` → 只在 stderr 打 `⚠ Sandbox disabled: …  Commands will run WITHOUT sandboxing` 然后照常运行（和 J.3 一致；此时 autoAllow 也不生效，Bash 仍全部来问）。经生产接线实测（进程内 daemon，`MAESTRO_CLAUDE_SANDBOX=1`，daemon 的 PATH 不含 bwrap）：会话先出一条 `error` 事件（`result` 的 `error_during_execution`，文字 “Sandbox required but unavailable …”），状态 running → error，随后进程以 code 1 退出（stderr “Refusing to start without a working sandbox” 也记为 `error` 事件），状态落到 dormant；**没有任何命令被执行**。UI 看到的是会话报错而不是静默无沙箱运行。**只测了“PATH 里没有 bwrap”；bwrap 在、但用户命名空间被禁用等其他不可用形态 NOT VERIFIED。**

### Q.6 结论与未验证

- 能做到：写入限制在 worktree + 它的 git 元数据（hooks / config 受保护）、loopback 与直连网络关闭、外网按主机逐个问我们、`dangerouslyDisableSandbox` 可整体关闭、缺依赖时拒绝启动、subagent 同样受限、worktree 内 `git add <file>`/`commit` 可用、worker 写不了 `.claude/settings*.json`、`.mcp.json` 等。
- **做不到 / 残留风险**：(1) 读不受限，必须靠 `denyRead` 列表（凭据目录、数据目录）——没列的路径（如其他项目的 `.env`）可读；经已批准的主机可被带出。(2) 主仓库 `.git` 的 refs / objects 可写：worker 能建 / 改任何分支（含 main，已验证建分支）；无法用 deny/allow 键收窄到 `maestro/*`。(3) 沙箱内 `git add -A` 不可用。(4) 一个有 `Bash` 的 reviewer / tester 如果也 autoAllow，会绕过 `policy.ts` 的 role 限制（reviewer 只读 allowlist），所以我们对它们不开 autoAllow。
- NOT VERIFIED：用户 `~/.claude/settings.json`（未读）里若有 `sandbox.excludedCommands` / `allowUnsandboxedCommands:true` 会不会与我们的 `--settings` 合并（`allowUnsandboxedCommands:false` 在我们的 `--settings` 里，布尔值通常是最后一个来源赢，但没测用户级 settings）；项目 settings 是否在 `-p` 下加载；`excludedCommands` 的真实语义；`config.worktree` / `core.hooksPath` 能否被利用；长跑稳定性与性能开销（每条命令多一次 bwrap）；`npm install`、`docker`、需要 unix socket / loopback 的工具；bwrap 在运行中途不可用；嵌套 / `enableWeakerNestedSandbox`；沙箱对 `WebFetch` / `WebSearch`（我们本来不给）；Codex 不受影响（本节只测 Claude）。

## R. 图片输入实测（2026-11-30，Claude Code 2.1.329，codex-cli 0.154.0，模型 haiku / gpt-5.6-luna）

方法：干净 env（无 API key，Claude 子进程只有 HOME/PATH/USER/LANG/TERM），scratch 在 `/var/tmp`；图片用 ffmpeg `drawtext` 画词（`PINEAPPLE42`、`KIWI7`）；Claude 用与生产相同的参数（`-p --input-format stream-json --output-format stream-json --verbose --permission-prompt-tool stdio --strict-mcp-config --tools ""`，chat 配置）直连；Codex 用 `CodexAppServer` + 生产的 `codexThreadSettings`（chat = 隔离 CODEX_HOME + `chat_min`；worker = `workspace-write`）。驱动脚本在 scratch，未入库；入库的真实回归是 `npm run e2e:images`。

### R.1 Claude（OBSERVED）

- **stream-json 的 user 消息带 `image` 块可用**：`content:[{type:"image",source:{type:"base64",media_type,data}},{type:"text",text}]`，模型读出了图里的词和背景色。PNG、JPEG、WebP、GIF 都行；`--tools ""` 的 chat 配置照常工作；一条消息两张图（逐个读出）也行。
- **`--resume` 后仍记得图**：第一个进程发图后退出，第二个进程 `--resume <session_id>` 问“之前那张图里的词”，答对。（CLI 自己把图存进 `~/.claude/projects/<cwd>/*.jsonl`，我们管不到那份。）
- **stdout 不回显用户消息**，所以 `raw.jsonl`（只记 CLI 的 stdout）里没有图片字节；不用加 `--replay-user-messages`。
- **声明类型不被检查**：PNG 字节声明成 `image/jpeg` 照样读对（CLI/API 自己嗅探）。所以类型必须由我们按魔数判定。
- **坏图不报错**：SVG（`image/svg+xml`）和“文本文件冒充 png”都不是错误——`result.is_error:false`，模型只是说“图没传过来，无法读取尺寸”。即不会有错误形态可供捕获，**不校验就会静默丢图**。
- **大小**（均 `is_error:false`，模型读对）：4000×3000、8000×8000、12000×3000 的纯色 PNG（几十~几百 KB）都行（CLI 自己缩放）；随机噪声 PNG 3.4 MB / 9.6 MB / 16 MB / **48 MB（单行 stdin 约 65 MB）** 都被接受并答对。没有试到上限；我们自己限制（见下）。

### R.2 Codex（OBSERVED）

- `codex app-server generate-json-schema`：`TurnStartParams.input[]` 的 `UserInput` 有 `{type:"image",url,detail?}`、`{type:"localImage",path,detail?}`（另有 audio / localAudio / skill / mention）。
- **chat（`chat_min`，隔离 home）与 worker 两种线程都能读图**：`image{url:"data:image/png;base64,…"}` 和 `localImage{path}` 都读对。
- **`localImage` 的路径由 app-server 自己（沙箱外）读取**：chat 线程里路径是 `/var/tmp/...`（不在 `chat_min` 允许读的范围内）照样读成功。所以我们给 `<数据目录>/sessions/<id>/attachments/<hash>.<ext>` 即可，不需要放进沙箱可读位置。
- **`image{url}` 的 data URL 会被 app-server 回显进通知流**：`item/started` / `item/completed` 的 `userMessage.content[].url` 含完整 base64，会进 `raw.jsonl`；`localImage` 的回显只有路径。**所以选 `localImage`**，另外对 raw 行做 base64 擦除作为兜底。
- **resume**：`localImage` 回合后 `thread/unsubscribe` → `thread/resume`，问“之前图里的词”答对；**删掉原文件后再 resume 也答对**（图已进 rollout）。
- 大小：随机噪声 PNG 3.4 / 9.6 / 16 MB 的 `localImage` 都行，9.6 MB 的 data URL 也行；8000×8000、12000×3000 纯色 PNG 行。
- 坏图同样**不报错**：SVG、文本冒充 png 的回合 `status:completed`，模型说“没能加载图片”；路径不存在也是 completed，模型说 file-not-found。`turn/start` 本身不拒绝。

### R.3 经生产接线（`npm run e2e:images`，进程内 daemon，真实 CLI）

Claude haiku chat 与 Codex chat（gpt-5.6-luna）各一次：上传 PNG（640×220，随机词）→ 发送 → 读回该词；会话 dormant 后唤醒再问 → 仍答对；唤醒后再带图发送 → 答对；event 行与 `raw.jsonl` 里没有 base64；`user_msg` 事件带引用。全部通过。模型有时把词读成带空格（“QUINCE DVBB”）或把 0 读成 O，脚本因此用无易混字母的随机词并忽略空白。

### R.4 未验证

- 动画 GIF 是否逐帧给模型（浏览器端未重新编码时原文件直接发出）；HEIC 只在浏览器能解码时（Safari / iOS）被转成 PNG/JPEG，Chrome 桌面解码 HEIC 会失败（提示不支持）；iOS 相机/相册的 `<input accept="image/*">` 行为未在真机测。
- 各 API 的真实上限（5 MB / 8000 px 之类）：本机只证明“CLI 接受 48 MB 的 stdin 行并答对”，没有找到失败点；我们的 8 MB/张、20 MB/条、5 张、8000 px 是自设值。
- 提示注入：图里的文字对模型等同用户输入，没有做对抗测试。
- Codex 的 rollout 里含图片字节（`codex-chat-home` 下），Claude 的 `~/.claude/projects` 同样；删除 session 时我们只删自己的 `attachments/` 目录，**这两份 CLI 自己的副本不会被清**。

## S. 各 CLI 实际使用的模型（2026-11-30，Claude Code 2.1.329，codex-cli 0.154.0）

目的：UI 不再写 “Default”，而是显示 CLI 实际用的模型。以下都是干净环境（`ANTHROPIC_API_KEY` / `OPENAI_API_KEY` 未设置）下的真实运行，scratch 在 `/var/tmp`。

### S.1 Claude（OBSERVED）

- `claude -p --output-format stream-json --verbose --model haiku "say hi"`：`system/init` 的 `model` = `claude-haiku-5-5`，assistant 消息的 `message.model` = `claude-haiku-5-5`，`result.modelUsage` 的唯一 key 也是 `claude-haiku-5-5`。**别名 `haiku` 在 init 里已被解析成完整 id**。
- 不带 `--model`：init `model` = `claude-sonnet-5-5`（assistant 与 modelUsage 一致）。即 init 事件在没有 `--model` 时也给出实际的默认模型，每次进程启动（包括 `--resume` 唤醒）都会重新给出。
- CLI 没有在启动前暴露默认模型的接口。`~/.claude/settings.json` 本机没有 `model` 键（只有 tui / theme / permissions 等）。`ANTHROPIC_*` / `CLAUDE_*` 环境变量被我们的子进程白名单剔除（`CHILD_ENV_NEVER`），所以 daemon 自己的 `ANTHROPIC_MODEL` 不会影响子进程，不能当作默认值来源。

### S.2 Codex（OBSERVED）

- app-server `thread/start`（`model: null`）的响应里有 `model`（本机 `gpt-6-astra`）、`modelProvider`（`openai`），`reasoningEffort` 为 `null`（没有显式设置时不报实际 effort）。该 `model` 等于 `model/list` 里 `isDefault: true` 的那一项（`gpt-6-astra`）；`model/list` 另有 `gpt-5.6-sol`、`gpt-5.6-terra`、`gpt-5.6-luna`。
- 一个还没有跑过 turn 的 thread 不能 `thread/resume`（`no rollout found`），所以 resume 的响应只在跑过 turn 后验证（见 S.3）。

### S.3 经生产接线（`npm run e2e:model`，进程内 daemon，真实 CLI）

全部 PASS：
- Claude 显式 `haiku`：session 的 `model` 保持 `haiku`，`resolved_model` = `claude-haiku-5-5` = raw.jsonl 里 init 的 model = assistant 的 `message.model`；首次启动前 `resolved_model` 为 null。
- Claude 默认模型：`resolved_model` = init 的 model（`claude-sonnet-5-5`）；`dormant` 后唤醒，raw.jsonl 里有第二条 init，`resolved_model` 跟着它更新。
- Codex 默认模型：`resolved_model` = `thread/start` 响应的 model = `model/list` 的默认项（`gpt-6-astra`）；唤醒（`thread/resume`）后等于 resume 响应里的 model。
- Codex 显式 `gpt-5.6-sol`：`model` = `resolved_model` = thread/start 响应的 model。
- `/api/models?agent=claude` 的 `default_model`（来源 “last session”）等于刚跑过的默认 session 的实际模型；Codex 的等于 model/list 默认项。

### S.4 未验证

- Codex 用户的 `~/.codex/config.toml` 设了 `model` 时，worker（普通 home）的默认模型是否仍等于 `model/list` 的 `isDefault`（本机没有设；chat / maestro 用隔离 home，不读用户 config）。
- Claude settings.json 的 `model` 写成别名（如 `opus`）时，表单只能显示该别名（未解析）；项目级 / 本地级 settings 对默认模型的覆盖不读。
- Claude 在一个进程中途改模型（`/model`）不会更新 `resolved_model`（我们的会话不支持中途换模型，只在每次启动时记录）。

## T. 上下文窗口大小与 ctx 数字的口径（2026-11-30，Claude Code 2.1.329，codex-cli 0.154.0）

### T.1 Claude（OBSERVED，真实 haiku 运行，`claude -p --output-format stream-json --verbose --model haiku`）
- `result.modelUsage["claude-haiku-5-5"].contextWindow` = **1000000**（同条还有 `maxOutputTokens` 128000、`inputTokens`、`cacheReadInputTokens` 等）。窗口大小按模型给出，每个 `result`（每个 turn）都带；本机该值是 1M，不假设对别的账号 / 模型一致，所以每个 turn 都重新读取。
- **`result.usage` 是整个 turn 内所有 API 调用的合计，不是最后一次调用**：一个带两次 Bash 调用的 turn（3 次 API 调用）里，三条 `assistant` 消息的 `usage` 的 `cache_read_input_tokens` 分别是 22301、38681、47451，`result.usage.cache_read_input_tokens` = 108433（正是三者之和）。`result.usage.iterations` 只有一项，等于**最后一次调用**（input 2 + cache_read 47451 + cache_creation 103 + output 3 = 47559）。
- 旧代码用的 `ctx` = result.usage 的 input+cache_read+cache_creation+output = 133841，对多步 turn 高估约 2.8 倍，也不能与窗口相比。**改为**：取 `usage.iterations` 的最后一项（CLI 自己的说法），没有则取最后一条顶层 assistant 消息的 usage，再没有才退回合计；仍是 input + cache_read + cache_creation + output（输出会成为下一轮的提示词）。分子（最后一次调用的整个提示词）与分母（模型窗口）口径一致。
- 该机器上单个最小请求的 cache_creation 就是 204757（本机配置的系统提示、插件等很大），所以即使 “say hi” 也已用掉约 20% 的 1M 窗口。

### T.2 Codex（OBSERVED，真实 chat 会话经进程内 daemon，两个 turn）
- `thread/tokenUsage/updated` 的 `tokenUsage.modelContextWindow` = **258400**（与 H 节早先观测一致），每次更新都带。
- `tokenUsage.last.totalTokens` = 15280 / 15298，`inputTokens`（含缓存的 `cachedInputTokens`）+ `outputTokens` 即其和；`total` 是累计（第二个 turn 30578）。`last` 是最后一次调用的用量，既有代码取 `last.totalTokens` 作 ctx，与 `modelContextWindow` 口径一致，不需要改。

### T.3 落地
- schema v10：可空列 `session.context_window`（启动自动备份）；每个 turn 结束时若 CLI 报告了窗口就更新，没报告则保持原值（不猜）。会话视图 / SSE 带 `context_window`。
- 前端：环 = `context_tokens / context_window`；没有窗口时只在 tooltip 里写 token 数，不画弧。

### T.4 未验证
- 窗口大小在会话中途换模型（`/model`）或 Claude 1M / 200K 变体切换时的表现；`modelUsage` 有多个模型（子 agent 用别的模型）时取与 init 模型同名的一项，没有则取第一项，没有实际观测。
- Claude 压缩（auto-compact）后 `iterations` 的形状；Codex 的 `modelContextWindow` 是否为有效窗口（可能小于模型标称值）未与官方文档核对。

## U. 新会话的上下文基线与上下文分类（2026-11-30，Claude Code 2.1.329，codex-cli 0.154.0）

方法：干净环境（ANTHROPIC_API_KEY / OPENAI_API_KEY 未设），临时目录在 /var/tmp，用 `buildClaudeArgs` 的真实参数（haiku）直接起 `claude -p` stream-json，发 “say hi”；Codex 经 `CodexAppServer` 隔离 home；生产路径经进程内 daemon（`startDaemon`）。每项 n=1。

### U.1 基线（第一个 turn，input + cache_read + cache_creation + output）
- Claude chat（`--tools ""`，不带 MCP、不带指令）：**3,929**（usage input 2 + cache 3,888 + output 38）；`get_context_usage`：System prompt 3,285，Messages 605，总 3,890 / 1,000,000。
- 同上 + `--append-system-prompt`（我们的 chat 指令 922 字符）：总 4,200，System prompt 3,593（指令约 +308）。
- Claude 经生产路径（chat + MCP 8 个工具 + 指令）：**6,942**。与上面的裸 chat + 指令对比，MCP 工具定义约 +2.7K（差值估算，未单独取 `mcpTools` 类）。
- Claude dev 工具集（Bash/Edit/Read/Write）：7,166（System tools 2,984）。worker 工具集（含 Task/Glob/Grep/Task* 等）裸跑 13,886（System tools 9,178）；reviewer 11,388（System tools 7,206）；生产路径 worker（+MCP 2 个工具 + 指令）**14,608**。
- Codex chat（生产路径，chat_min 权限 + MCP + 指令）：**15,265**（input 15,259，其中 cached 11,776）；Codex worker（生产路径）14,766。
- Codex 裸线程（隔离 home，无 MCP、无 developerInstructions）：**13,327**；加我们的 developerInstructions（1,065 字符）：13,560（指令约 +233）。所以 Codex 的 ~15K 里 ~13.3K 是 CLI 自带的系统提示 + 内置工具定义，我们的指令约 0.2K，MCP 工具与权限说明约 1.7K（差值估算）。
- 窗口：Claude haiku 1,000,000，Codex 258,400。

### U.2 CLI 是否暴露分类
- **Claude：有。** CLI 二进制里有控制请求 `get_context_usage`（也有 `get_usage`，未试）。在 stream-json 里发 `{"type":"control_request","request_id":...,"request":{"subtype":"get_context_usage"}}`，立即得到 `control_response`，`response` 含 `categories:[{id,name,tokens,color,kind}]`（id 见到 system_prompt、system_tools、messages、autocompact_buffer（kind buffer，33,000）、free_space（kind free）；有 MCP 时应有 mcp_tools / skills 等，本次没有 MCP 时数组里不出现）、`totalTokens`、`maxTokens`、`percentage`、`autoCompactThreshold`、`gridRows`（可视化网格，我们不用）、`messageBreakdown`（工具调用 / 结果 / 附件 token，`attachmentsByType` 里有 prompt_snapshot 等）、`mcpTools` / `memoryFiles` / `agents` / `mcpInstructions`（本次空数组）、`apiUsage`。该响应的 totalTokens 与 usage 口径差几十 token（3,890 vs 3,888 + 输出）。
- 作为 user 消息发 `/context`：未试（`-p` 模式下斜杠命令的行为不在本次范围）；只试了控制请求。
- **Codex：没有。** `codex app-server generate-json-schema` 里 `ThreadTokenUsage` 只有 `total` / `last`（`TokenUsageBreakdown`：total / input / cachedInput / cacheWriteInput / output / reasoningOutput）与 `modelContextWindow`，没有按类别的数据（搜 context 相关字段只有 contextCompaction、contextWindowExceeded 等无关项）。所以 Codex 面板只显示总量，不编分类。

### U.3 落地
见 design.md 变更记录三十八：schema v11 `session.context_breakdown`，每个 turn 后请求一次，Codex 面板单段条加一句 “新会话已约 13K（内置指令与工具定义，实测）”。

### U.4 未验证
- 8s 超时内 `get_context_usage` 在 turn 进行中 / 压缩后 / 有 MCP 与 skills 时的字段；MCP 工具与指令各自的精确 token（只用差值估算）；Codex 各部分只靠与裸线程的差值，且 chat_min 权限描述的占比未单独测；`get_usage` 请求的含义；`/context` 斜杠命令。

