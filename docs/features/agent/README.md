# Agent 对话

- 源码：`src/modules/agent/`
- 入口：被唤醒规则接受且未匹配 `/TTS` 的群消息，以及 C2C 私聊消息，进入 `AgentService`。
- 模型：通过 DeepSeek 的 OpenAI 兼容 `chat/completions` 接口调用，默认使用 `deepseek-v4-pro`，文本对话、会话摘要和图片理解共用 `deepseek.model` 配置。
- 会话：群聊按 `qqbot:<appId>:group:<groupOpenid>:user:<userOpenid>` 隔离到群成员，私聊使用 `qqbot:<appId>:user:<userOpenid>`；缺少成员标识的旧格式群 @ 消息兼容群级会话。近期上下文保存在内存中，空闲 30 分钟后清理；成功完成的用户消息和最终回复另存到本地会话档案，供 `search_history` 按需查询。

## 配置

在运行环境中设置以下变量：

```dotenv
DEEPSEEK_API_KEY=your-api-key
```

`DEEPSEEK_API_KEY` 未配置时，机器人会返回暂时不可用提示，不会阻止 Nest 应用启动。

非敏感的 DeepSeek 地址、模型和超时位于 `src/config/configuration.ts` 的 `deepseek` 配置中。

上下文预算和摘要策略位于 `src/config/configuration.ts` 的 `agent` 与 `deepseek` 配置中。`AgentModelService` 根据当前模型的规格计算输入预算：模型窗口减去输出上限和安全余量。按 [DeepSeek 官方规格](https://api-docs.deepseek.com/quick_start/pricing)，内置目录精确识别 `deepseek-v4-pro`、`deepseek-flash`、`deepseek-v4-flash` 和 `deepseek-v4-flash-vision-exp`，上下文均保守按 1,000,000 token 计算。默认扣除 2,048 个输出 token 和 8,192 个安全余量，得到 989,760 个输入 token。自定义模型通过 `deepseek.modelProfiles` 按模型名配置容量，未知且未配置规格的模型会明确报错，不猜测容量或联网发现规格。接近预算上限时会生成摘要，近期内存最多保留 200 条消息。请求前使用保守估算裁剪内容，DeepSeek 返回的 `usage` 记录实际消耗。日志中的会话和消息 ID 使用 SHA-256 摘要，不记录完整聊天内容。

每次对话请求开始时固定本次模型规格；上下文组装、摘要、各轮工具交互与最终回答共用该规格，下一次请求再读取当前配置。配置文件变更仍需重新构建并重启服务，当前没有运行时切换模型的管理接口。自定义规格与输出限制见 [模型规格与上下文](./memory.md#模型规格与上下文)。

记忆生命周期、上下文组装、token 观测和后续持久化/检索方向见 [Agent 记忆与上下文](./memory.md)。

## 工具

Agent 工具采用注册表模式。每个工具提供名称、说明、JSON Schema 参数和异步执行函数。`agent.maxToolRounds` 默认为 `6`，表示一次请求最多执行 6 轮工具调用；模型提前返回文字时立即结束。达到上限后，额外请求一次禁用工具的最终回答，让模型根据已有结果收尾，最终回答不占工具轮次。

同一次请求会按工具名和解析后规范化的参数复用已有结果，参数对象的键顺序不影响匹配，避免相同搜索或语音发送重复执行；新参数仍会执行。如果整轮都是重复调用，会提前进入最终回答。收尾请求失败、返回空文本或仍要求调用工具时，会返回明确的未完成提示，不再因为达到工具轮次上限而丢弃本次处理结果。QQ 任务仍受默认 120 秒的总时限约束。

`agent.completion.usage` 日志通过 `finalizing` 和 `finalizationReason` 标记收尾调用及其原因（`tool_round_limit` 或 `repeated_tool_calls`）；`agent.tool.result` 日志记录工具名、轮次、是否复用缓存、结果字符数和耗时，不记录工具参数或结果正文。

当前工具：

- `text_to_speech`：调用 MiniMax 生成 MP3，交给 QQ 转存后发送到当前群，最多接受 500 个字符；支持按官方音色名称、ID 或自然描述选择音色。
- `web_search`：按 `src/config/configuration.ts` 中的 Provider 顺序搜索互联网，Tavily 失败时回退 DeepSeek Search。
- `search_history`：通过 `scope` 选择独立的会话或群聊档案。`conversation`（默认）查询当前用户与机器人的问答；`group` 查询当前群实际收到并归档的成员消息，私聊不可使用。支持关键词、时间范围和 1 到 10 条结果，默认 5 条，结果最多约 4,000 个估算 token；模型不能指定其他群、会话或用户。详见 [历史检索](./memory.md#按需查询历史)。

工具执行失败会作为工具结果交给模型处理。暂不开放任意 shell、文件系统、URL 抓取或代码执行能力；如果后续增加这类工具，必须补充白名单、超时、大小限制和权限确认。

私聊没有群语音发送上下文，调用 `text_to_speech` 时会明确返回不支持，不会向群里发送消息。

同一轮工具语音和最终文字回复使用不同的 `msg_seq`，并共用 QQ 被动回复次数。短回复使用 Markdown，长回复分片为纯文本；额度不足时通过 `/MORE` 续发，见 [长回复与续发](../bot/conversations.md#长回复与续发)。语音配置和失败行为见 [TTS 文档](../tts/README.md)。

## 消息处理

QQ Webhook 在验签并接受事件后返回 HTTP `200` 和 `{ "op": 12 }`。`BotEventService` 在后台分发固定命令或调用 Agent，模型请求和工具执行完成后通过 QQ 消息接口回复。Agent 的群聊和私聊短回复使用 `msg_type: 2` 的 Markdown，长回复分片使用 `msg_type: 0` 的纯文本；固定命令和语音消息继续使用各自的消息类型。近期上下文和队列保存在内存中，成功完成的对话档案写入 `history.storageDir`；进程重启后不会自动恢复上下文，但可通过 `search_history` 查询档案。

同一群成员或私聊会话按接收顺序执行，后续消息读取上一轮完成后的上下文。群聊免 @ 续聊的配置和平台权限见 [群聊续聊与私聊](../bot/conversations.md)。

发送 `/NEW` 或 `/CLEAR` 会等待清除当前群成员或私聊用户的会话档案，再清除摘要和近期消息并确认；群聊原始消息档案独立保留，该命令本身也可能作为收到的群消息归档。

## 图片消息

QQ 消息中的 `attachments` 图片会先交给独立的图片理解 provider，再把图片描述作为不可信参考文本交给现有 Agent。图片理解与文本 Agent 共用 `DEEPSEEK_API_KEY`；非敏感地址、模型和超时位于 `src/config/configuration.ts`，默认模型为 `deepseek-v4-pro`。图片 URL 只在处理当前消息时使用，不会写入会话记忆。图片理解暂时失败时，如果消息包含文字，Agent 会继续处理文字并明确忽略不可用的图片参考。每条消息最多处理 4 张 HTTPS 图片。
