# Agent 对话

- 源码：`src/modules/agent/`
- 入口：被唤醒规则接受且未匹配 `/TTS` 的群消息，以及 C2C 私聊消息，进入 `AgentService`。
- 模型：通过 DeepSeek 的 OpenAI 兼容 `chat/completions` 接口调用，默认使用 `deepseek-v4-pro`，文本对话、会话摘要和图片理解共用 `deepseek.model` 配置。
- 会话：群聊按 `qqbot:<appId>:group:<groupOpenid>:user:<userOpenid>` 隔离到群成员，私聊使用 `qqbot:<appId>:user:<userOpenid>`；缺少成员标识的旧格式群 @ 消息兼容群级会话。历史保存在内存中，空闲 30 分钟后清理，使用 token 预算保留近期消息，较早消息会压缩为滚动摘要，最多维护 1000 个会话。

## 配置

在运行环境中设置以下变量：

```dotenv
DEEPSEEK_API_KEY=your-api-key
```

`DEEPSEEK_API_KEY` 未配置时，机器人会返回暂时不可用提示，不会阻止 Nest 应用启动。

非敏感的 DeepSeek 地址、模型和超时位于 `src/config/configuration.ts` 的 `deepseek` 配置中。

上下文预算和摘要策略位于 `src/config/configuration.ts` 的 `agent` 配置中：默认每次请求为系统提示词、工具定义、摘要、近期消息和当前消息分配约 8,000 个输入 token，并为输出预留 2,048 个 token；接近预算上限时会生成摘要。内存层保留最多 200 条近期消息作为摘要输入，避免在摘要触发前过早丢失历史。请求前会使用保守估算裁剪内容，DeepSeek 返回的 `usage` 会通过 Nest 日志记录实际 prompt、completion 和 total token。日志中的会话和消息 ID 使用 SHA-256 摘要，不记录完整聊天内容。

记忆生命周期、上下文组装、token 观测和后续持久化/检索方向见 [Agent 记忆与上下文](./memory.md)。

## 工具

Agent 工具采用注册表模式。每个工具提供名称、说明、JSON Schema 参数和异步执行函数，模型可以在一轮对话中调用工具，最多连续调用 4 轮。

当前工具：

- `text_to_speech`：调用 MiniMax 生成 MP3，交给 QQ 转存后发送到当前群，最多接受 500 个字符；支持按官方音色名称、ID 或自然描述选择音色。
- `web_search`：按 `src/config/configuration.ts` 中的 Provider 顺序搜索互联网，Tavily 失败时回退 DeepSeek Search。

工具执行失败会作为工具结果交给模型处理。暂不开放任意 shell、文件系统、URL 抓取或代码执行能力；如果后续增加这类工具，必须补充白名单、超时、大小限制和权限确认。

私聊没有群语音发送上下文，调用 `text_to_speech` 时会明确返回不支持，不会向群里发送消息。

同一轮工具语音和最终文字回复使用不同的 `msg_seq`，并共用 QQ 被动回复次数。短回复使用 Markdown，长回复分片为纯文本；额度不足时通过 `/MORE` 续发，见 [长回复与续发](../bot/conversations.md#长回复与续发)。语音配置和失败行为见 [TTS 文档](../tts/README.md)。

## 消息处理

QQ Webhook 在验签并接受事件后返回 HTTP `200` 和 `{ "op": 12 }`。`BotEventService` 在后台分发固定命令或调用 Agent，模型请求和工具执行完成后通过 QQ 消息接口回复。Agent 的群聊和私聊短回复使用 `msg_type: 2` 的 Markdown，长回复分片使用 `msg_type: 0` 的纯文本；固定命令和语音消息继续使用各自的消息类型。固定命令仍然优先执行；任务及会话保存在内存中，进程重启后不恢复。

同一群成员或私聊会话按接收顺序执行，后续消息读取上一轮完成后的上下文。群聊免 @ 续聊的配置和平台权限见 [群聊续聊与私聊](../bot/conversations.md)。

发送 `/NEW` 或 `/CLEAR` 会清除当前群成员或私聊用户的摘要和近期消息；该命令本身不会进入 Agent 历史。

## 图片消息

QQ 消息中的 `attachments` 图片会先交给独立的图片理解 provider，再把图片描述作为不可信参考文本交给现有 Agent。图片理解与文本 Agent 共用 `DEEPSEEK_API_KEY`；非敏感地址、模型和超时位于 `src/config/configuration.ts`，默认模型为 `deepseek-v4-pro`。图片 URL 只在处理当前消息时使用，不会写入会话记忆。图片理解暂时失败时，如果消息包含文字，Agent 会继续处理文字并明确忽略不可用的图片参考。每条消息最多处理 4 张 HTTPS 图片。
