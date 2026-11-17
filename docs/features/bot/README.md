# QQ 机器人

- 源码：`src/modules/bot/`
- `BotEventService` 负责群聊和私聊消息校验、去重、命令分发和后台任务执行。
- `GroupConversationService` 管理同群同成员的免 @ 续聊窗口。
- `BotService` 负责现有 QQ 消息 API 和媒体发送能力。
- `BotController` 保留 `GET /api/bot/test`。
- `POST /api/bot/webhook` 由 [Webhook 模块](../webhook/README.md)提供，验签后调用 `BotEventService`。

## 消息处理

群聊支持 `GROUP_AT_MESSAGE_CREATE` 和 `GROUP_MESSAGE_CREATE`：@ 机器人后，同群同成员可在空闲 2 分钟内免 @ 续聊，每条接受的消息续期；其他成员需要自行 @ 唤醒。全量消息里的 `mentions[].is_you` 也能识别对当前机器人的 @。群主需开启全量消息接收，开放平台需订阅相应事件。

群聊的 `/TTS`、`/SONG` 优先交给现有 command handler，其他接受的群消息进入 `AgentService`。`C2C_MESSAGE_CREATE` 直接进入私聊 Agent，并通过单聊接口回复；固定命令和发送语音的工具仍仅适用于群聊。

`/TTS` 和 Agent 语音工具均使用 MiniMax MP3 链接，由 QQ 群媒体接口转存后发送。无需本地音频文件或转换程序，详细配置见 [TTS 文档](../tts/README.md)。

所有分支都在后台执行，HTTP 回调在接受任务后立即返回 ACK。同一会话按接收顺序执行，不同会话可并行；后台异常使用 Nest Logger 记录，避免未处理的 Promise rejection。

处理中的消息与成功处理的消息分别去重，键包含场景、群或用户 ID、消息 ID；群 @ 与全量事件中的同一条消息共用去重记录。成功记录最多保留 1000 条；失败不会标记为已成功，后续投递可再次尝试。任务、去重及唤醒状态均不持久化。

配置、平台权限和验收步骤见 [群聊续聊与私聊](./conversations.md)。

详细业务规则按命令或消息流程拆分到本目录。
