# Slack 通知设置（给用户，一步一步）

> **Slack 是可选的，目前没有启用（默认关）。** Maestro 的“通知”现在是网页里的应用内 Inbox（侧栏 “Inbox”），不需要任何设置。只有你以后想把通知同时推到 Slack 时才按本文操作；真实 Slack 一次都没有试过（UNVERIFIED）。

这一步只做**出站**通知：Maestro 把“需要你决定 / 完成 / 失败 / 额度快满”的事发到 Slack 一个频道里，每个 session 一个线程。Slack 里不能批准或回答，点链接回到 Maestro 网页处理。

凭据只放在你自己机器上的文件里，不要贴给任何人（也不要贴给 Claude / Maestro 的会话）。

## 方案 A：Slack app + bot token（推荐，支持线程）

1. 打开 https://api.slack.com/apps ，点 **Create New App** → **From scratch**，起名（例如 `Maestro`），选你的 workspace。
2. 左侧 **OAuth & Permissions** → **Scopes** → **Bot Token Scopes**，添加 `chat:write`。
   - 可选：加 `chat:write.public`，这样 bot 不用被邀请就能往公开频道发。不加就必须按第 4 步邀请 bot。
3. 同页顶部点 **Install to Workspace**（或 Install App），确认授权。装好后页面上会显示 **Bot User OAuth Token**，以 `xoxb-` 开头。
4. 在 Slack 里打开你要接收通知的频道，输入 `/invite @Maestro`（你的 app 名）把 bot 邀请进去。私有频道也一样。
5. 把 token 存进文件（在装 Maestro 的那台机器上；`pbpaste` 之类按你的系统换成粘贴方式）：

   ```sh
   umask 077
   read -r -s -p "Paste the Bot User OAuth Token: " T; echo
   printf '%s\n' "$T" > ~/.maestro-ai/slack-token
   unset T
   chmod 600 ~/.maestro-ai/slack-token
   ls -l ~/.maestro-ai/slack-token    # 应该是 -rw-------
   ```

   权限不是 0600（组或其他人可读）时 Maestro 会**拒绝使用**，并在启动日志和 Notifications 对话框里提示。
6. 找频道 id：在 Slack 里右键频道名 → **View channel details**（桌面版），拉到最下面能看到 **Channel ID**，形如 `C0123456789`。
7. 设置环境变量并重启 daemon（按你启动 daemon 的方式设置，例如 systemd 的 `Environment=` 或启动脚本）：

   ```sh
   export MAESTRO_SLACK_CHANNEL=C0123456789
   export MAESTRO_PUBLIC_URL=http://100.x.y.z:7777    # 通知里链接的基址；不设时默认用 daemon 检测到的 Tailscale 地址，检测不到就不带链接
   ```

8. 重启 Maestro daemon。启动日志里应有一行：`Slack notifications: ON (Web API chat.postMessage, channel C0123456789, threads per session) ...`。
   如果是 `OFF (...)`，括号里写了原因（文件不存在、权限不对、没设 channel……），不会包含 token。
9. 在网页侧栏点 **Notifications** → **Send test message**，频道里应出现一条 “Maestro test message”。

### 其他环境变量（都有默认值）

| 变量 | 作用 |
|---|---|
| `MAESTRO_SLACK_DETAIL=1` | 审批通知额外带一行截断到 160 字符的命令 / 路径。**默认关**；见下面的隐私说明。 |
| `MAESTRO_SLACK_MAX_PER_MIN` | 每分钟最多发多少条，默认 20；超出的丢弃并补一行 “N more suppressed”。 |
| `MAESTRO_SLACK_TOKEN_FILE` / `MAESTRO_SLACK_WEBHOOK_FILE` | 改凭据文件位置（默认在数据目录 `~/.maestro-ai/` 下）。 |

在网页的 Notifications 对话框里可以开关五类通知（审批、问题、完成、失败 / 出错、额度 80% / 95%），会话菜单里可以单独静音某个会话。

## 方案 B：Incoming Webhook（更简单，但不能分线程）

1. 在你的 Slack app 里（同上创建）打开 **Incoming Webhooks** → 打开开关 → **Add New Webhook to Workspace** → 选频道，复制 Webhook URL（`https://hooks.slack.com/services/...`）。
2. 存进文件并收紧权限：

   ```sh
   umask 077
   read -r -s -p "Paste the webhook URL: " U; echo
   printf '%s\n' "$U" > ~/.maestro-ai/slack-webhook
   unset U
   chmod 600 ~/.maestro-ai/slack-webhook
   ```

3. 不需要 `MAESTRO_SLACK_CHANNEL`（频道在 webhook 里定死了）；重启 daemon。
4. 限制：webhook **不能回复线程**，每条通知都是频道里独立的一条（消息里带会话名，所以仍能分辨）。同时有 bot token 文件时优先用 bot token。

## 隐私说明（Slack 会保存这些内容）

- 发出去的消息默认只有：事件类型、会话名、project 名、agent（claude / codex）、审批的风险等级与原因类别（例如 “shell command, protected file”）、问题或 report 摘要的**前 200 字符**、以及回到 Maestro 的链接。
- **默认不发**命令原文、文件内容、diff、工具输入、图片。设 `MAESTRO_SLACK_DETAIL=1` 才会为审批多带一行截断的命令 / 路径（≤160 字符）。
- 问题和 report 的前 200 字符是模型写的，可能提到项目细节。如果频道有很多人或你不想让这些内容留在 Slack，就关掉 “Questions” / “Finished” 类，或者只用 webhook 发到一个私人频道。
- 模型写的文本里的 `@channel`、`<@用户>`、链接都会被去掉或转义，会话不能借通知 @ 人或塞链接；会话也没有任何工具能直接往 Slack 发消息。
- 链接指向你的 Tailscale 地址，只有在你的 tailnet 里才打得开。
- 不想要了：删掉 `~/.maestro-ai/slack-token`（和 `slack-webhook`）并重启；在 Slack 的 app 页面可以 Revoke / 重新生成 token。

## 常见问题

- 启动日志 `refused: ... permissions are 644`：`chmod 600 ~/.maestro-ai/slack-token`，重启。
- 日志 `Slack: delivery failed (not_in_channel)`：bot 还没被邀请进频道（第 4 步），或加上 `chat:write.public`。
- `channel_not_found`：频道 id 写错，或私有频道没邀请 bot。
- `invalid_auth` / `token_revoked`：token 不对或已撤销，重新复制 Bot User OAuth Token。
- 看不到链接：没设 `MAESTRO_PUBLIC_URL` 且 daemon 没检测到 Tailscale 地址。
- 测试按钮失败时对话框里只显示 Slack 的错误码，不会显示 token。

> 以上步骤对应的真实 Slack 行为**尚未在真实 Slack 上验证**（开发时只对本地假 Slack 服务器测过）；如果和实际界面或响应不符，以 Slack 官方文档为准，并告诉我们哪里不一样。
