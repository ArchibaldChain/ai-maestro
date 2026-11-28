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
