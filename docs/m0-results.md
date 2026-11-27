# M0 验证结果记录

> 日期：2026-11-26。目的：记录到目前为止所有实验结论，避免重跑。
> 证据位置：原始材料在 session scratchpad（`<SCRATCH>` = `/tmp/claude-1000/-home-archibald-projects-ai-orchestrator/a91a0965-b5b7-4586-8a17-0a57c2fb2c76/scratchpad`，重启可能被清掉）。精简、脱敏后的样例在 `docs/m0-samples/`。
> 标记：**已验证** = 本机实测；**文档** = 只来自 `--help`/官方说明；**待验证** = 未测。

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

缺口（待验证）：除 deny 外其余路径仍可读（包括 `$HOME`）；非 shell 读取途径（`view_image`、MCP 工具、code_mode exec）未测；`--disable shell_tool` 未测；execpolicy 规则未测（它只匹配命令，不管文件）。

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
| S6 | Claude 额度耗尽 / rate limit 的事件与错误形态 |
| S7 | Codex 额度耗尽形态（rollout、app-server 错误、`rateLimitReachedType`） |
| S8 | Claude 接 Anthropic-compatible / 本地 endpoint |
| S9 | Codex custom model provider |
| S5b | deny profile 下 Codex 非 shell 读取途径：`view_image`、MCP 工具、code_mode exec；`--disable shell_tool` |
| — | app-server 事件中 Codex subagent（multi_agent）的可见性 |
| — | Claude：非只读 subagent Bash 是否走 stdio 提示；`allow` + updatedInput；`--permission-prompts` 行为 |
| — | `claude --bg` 在接受 trust 之后的行为；后台 job state 文件 |
| — | 唤醒长旧 session 的实际 cache 成本 |
| — | S10 对照组；`baseInstructions` 等其他 instructions 方式 |
| — | 每 session 独立 CODEX_HOME 是否丢失登录（已规避，不打算用） |
