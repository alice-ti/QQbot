# QQ 机器人

- 源码：`src/modules/bot/`
- `BotEventService` 负责消息去重、限流和后台任务编排。
- `BotMessageParserService` 负责群聊、私聊消息校验和归一化，并记录群消息档案。
- `BotMessageHandlerService` 负责本地命令分发及 Agent 调用。
- `BotReplyService` 负责控制消息、回复分片和发送配额，配合 `ReplyDeliveryService` 保留待续发内容。
- `BotStreamingReplyService` 管理公开正文增量和发送降级；私聊通过 `QqStreamService` 更新原生流式消息，群聊使用普通文本片段。
- `GroupConversationService` 管理同群同成员的免 @ 续聊窗口。
- `ConversationTaskService` 集中管理会话排队、停止控制器、执行超时及任务清理。
- `ConversationMessageQueueService` 合并待处理纯文本，并为运行中补充提供模型轮次边界。
- `AgentSettingsCommandHandler` 处理当前会话的模型、思考强度和状态查询命令。
- `BotService` 负责现有 QQ 消息 API 和媒体发送能力。
- `BotController` 保留 `GET /api/bot/test`。
- `POST /api/bot/webhook` 由 [Webhook 模块](../webhook/README.md)提供，验签后调用 `BotEventService`。

## 源码组织

实现按消息处理职责归档，单元测试与对应实现相邻：

| 目录             | 职责                                             |
| ---------------- | ------------------------------------------------ |
| `events/`        | 事件入口、消息校验归一化、群消息正文提取与会话键 |
| `handlers/`      | 控制命令、业务分发及 TTS 命令处理                |
| `replies/`       | 回复分片、发送配额和待续发内容                   |
| `conversations/` | 免 @ 窗口、消息合并、会话任务队列、取消与超时    |
| `api/`           | QQ 平台凭据与消息、媒体接口                      |

根目录保留模块与控制器，协议 DTO、接口和常量分别在已有的 `dto/`、`interfaces/`、`constants/` 中维护。

## 消息处理

群聊支持 `GROUP_AT_MESSAGE_CREATE` 和 `GROUP_MESSAGE_CREATE`：@ 机器人后，同群同成员可在 `qq.groupFollowUpMs` 配置的窗口内免 @ 续聊，每条接受的消息续期；其他成员需要自行 @ 唤醒。全量消息里的 `mentions[].is_you` 也能识别对当前机器人的 @。群主需开启全量消息接收，开放平台需订阅相应事件。

群聊和私聊的 `/HELP`、`/STOP`、`/NEW`、`/CLEAR`、`/MORE`、`/MODEL`、`/EFFORT`、`/STATUS` 使用本地命令处理，不调用模型。模型与思考强度选择只影响当前会话的后续请求；状态命令不等待长任务结束。群聊的 `/TTS` 优先交给现有 command handler，其他接受的群消息进入 `AgentService`。`C2C_MESSAGE_CREATE` 的普通消息进入私聊 Agent，并通过单聊接口回复；`/TTS` 和发送语音的工具仍仅适用于群聊。

`/TTS` 和 Agent 语音工具均使用 MiniMax MP3 链接，由 QQ 群媒体接口转存后发送。无需本地音频文件或转换程序，详细配置见 [TTS 文档](../tts/README.md)。

所有回复都在后台发送，HTTP 回调在接受任务后立即返回 ACK。同一会话按批次顺序执行，尚未开始的相邻纯文本可合并并使用最新消息的 `msg_id` 回复，命令、附件与引用内容形成合并边界，附件不限于图片。`qq.messageHandlingMode` 控制后续批次排队或在模型轮次边界补充到运行中请求；已消费的补充绑定当前任务，不重复执行。不同会话可并行；`/STOP` 接收时立即取消当前会话，停止待执行任务并关闭免 @ 窗口，确认消息不等待旧任务。后台异常使用 Nest Logger 记录，避免未处理的 Promise rejection。具体规则见 [排队合并与运行中补充](./conversations.md#排队合并与运行中补充)。

`qq.maxPendingMessages` 限制普通待处理消息及任务，`qq.maxPendingControlMessages` 为本地控制命令及通知保留独立的有界容量。普通池满时控制任务仍可使用其独立名额，控制池本身也有限额；`/STATUS` 不占用长任务的串行等待位置，仍受接收规则、用户限频和控制池容量约束。默认值以配置源码为准。

单任务执行期限由 `qq.taskTimeoutMs` 配置，从该任务实际开始运行计时，排队时间不计入；超时仅结束当前任务，后续排队消息仍可执行。超时记录独立告警，当前事件标记为已处理，防止重投再次运行模型或工具。配置值必须为正安全整数，当前取值见 [configuration.ts](../../../src/config/configuration.ts)。

`qq.userRateLimitMax` 和 `qq.userRateLimitWindowMs` 控制每人的消息额度与窗口，同一群聊 openid 跨群共享限额，私聊使用独立命名空间。重复投递不额外计数，未唤醒、机器人自身等忽略的事件不占额度。超限仍返回 Webhook ACK，同窗口最多发送一次等待提示，不调用 Agent 或语音服务。`/STOP` 不受普通限额阻挡，其确认消息另限每窗口 3 次。配置、停用和内存限制见 [群聊续聊与私聊](./conversations.md)。

处理中的消息与已处理的消息分别去重，键包含场景、群或用户 ID、消息 ID；群 @ 与全量事件中的同一条消息共用去重记录。已处理记录最多保留 1000 条；业务执行失败允许后续投递再次尝试。Agent 已生成回复但发送失败时，事件仍标记为已处理，剩余文本供 `/MORE` 续发，避免重复运行模型和工具。任务、去重、待发回复及唤醒状态均不持久化；活跃上下文和摘要另存检查点，重启后只恢复仍在空闲期限内的会话，不恢复旧任务。

`/NEW`、`/CLEAR` 清除当前会话的问答档案、工具结果、近期记忆与检查点，同时清除待续发内容，当前群的共享消息档案独立保留。四类私有数据目录为 `history.storageDir`、`groupHistory.storageDir`、`memory.storageDir` 与 `toolResults.storageDir`；路径、隔离与部署层级见 [操作指南](../../operations.md#环境配置)。

配置、平台权限和验收步骤见 [群聊续聊与私聊](./conversations.md)。

消息接收与续聊规则由 Bot 管理；对话记忆和档案的保存范围见 [Agent 记忆与上下文](../agent/memory.md)，模型选择和上下文预算见 [Agent 模型规格与预算](../agent/models.md)。

详细业务规则按命令或消息流程拆分到本目录。
