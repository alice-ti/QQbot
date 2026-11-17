# QQ 机器人

- 源码：`src/modules/bot/`
- `BotEventService` 负责群消息校验、去重、命令分发和后台任务执行。
- `BotService` 负责现有 QQ 消息 API 和媒体发送能力。
- `BotController` 保留 `GET /api/bot/test`。
- `POST /api/bot/webhook` 由 [Webhook 模块](../webhook/README.md)提供，验签后调用 `BotEventService`。

## 消息处理

`/JM`、`/TTS`、`/SONG` 优先交给现有 command handler，其他群消息进入 `AgentService`。所有分支都在后台执行，HTTP 回调在接受任务后立即返回 ACK。后台异常使用 Nest Logger 记录，避免未处理的 Promise rejection。

处理中的消息与成功处理的消息分别去重，键为群 ID 与消息 ID。成功记录最多保留 1000 条；失败不会标记为已成功，后续投递可再次尝试。任务和去重状态均不持久化。

详细业务规则按命令或消息流程拆分到本目录。
