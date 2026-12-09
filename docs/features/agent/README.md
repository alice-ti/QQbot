# Agent 对话

- 源码：`src/modules/agent/`
- 目录：`runtime/` 放对话编排，`context/` 放上下文与摘要，`tools/` 放工具注册和实现；历史检索集中在 `tools/search-history/`。同一能力的多场景测试与工厂聚合到其 `testing/` 下。
- 入口：被唤醒规则接受且未匹配 `/TTS` 的群消息，以及 C2C 私聊消息，进入 `AgentService`。
- 模型接入：当前 `AGENT_PROVIDER` 绑定到 `DeepSeekProvider`；模型规格、预算和实际配置关联统一见 [模型规格与 Provider](./models.md)。
- 会话：群聊按群成员隔离，私聊按用户隔离；近期上下文和摘要保存在内存中，完成的对话另存本地档案，供 `search_history` 按需查询。隔离键和生命周期见 [记忆与上下文](./memory.md)。

## 配置

在运行环境中设置以下变量：

```dotenv
DEEPSEEK_API_KEY=your-api-key
```

`DEEPSEEK_API_KEY` 未配置时，机器人会返回暂时不可用提示，不会阻止 Nest 应用启动。

连接配置、模型选择、上下文与摘要策略、内存和历史存储的字段说明统一见 [配置说明](./configuration.md)，当前值以 [配置文件](../../../src/config/configuration.ts) 为准。

文档按职责关联：

- [记忆与上下文](./memory.md)：会话隔离、摘要、上下文裁剪、清理、历史检索和 token 观测。
- [模型规格与 Provider](./models.md)：规格解析、输入预算、请求内固定规格，以及当前接入的实际关联。
- [配置说明](./configuration.md)：各配置项的作用、修改入口和变更影响。
- [工具契约与请求恢复](./reliability.md)：统一参数校验、结构化失败、模型结束状态、有限重试及阶段观测。
- [工具结果按需读取](./tool-results.md)：完整结果保存、私有引用、分页查询和清理。
- [流式回复](./streaming.md)：模型增量、QQ 私聊原生流式、群聊分片和失败处理。

## 工具

Agent 工具采用注册表模式。每个工具提供名称、说明、JSON Schema 参数和异步执行函数。一次请求允许的工具轮次由 `agent.maxToolRounds` 控制；模型提前返回文字时立即结束。达到上限后，额外请求一次禁用工具的最终回答，让模型根据已有结果收尾，最终回答不占工具轮次。

同一次请求会按工具名和解析后规范化的参数复用已有结果，参数对象的键顺序不影响匹配，避免相同搜索或语音发送重复执行；新参数仍会执行。如果整轮都是重复调用，会提前进入最终回答。收尾请求失败、返回空文本或仍要求调用工具时，会返回明确的未完成提示。任务执行期限由 `qq.taskTimeoutMs` 控制，见 [对话任务](../bot/conversations.md)。

工具在 `AgentTool` 上通过纯同步的 `isConcurrencySafe(args)` 声明是否允许并发，元数据不会发送给模型。只有明确返回 `true` 才可并行；未声明、返回其他值或分类异常都默认串行。当前 `web_search`、`web_fetch` 和 `read_tool_result` 显式允许并发，语音和历史查询保持默认串行。

`AgentToolExecutorService` 参考 DeepSeek Harness 的 [工具调度器](https://unpkg.com/@deepseek-ai/dsh-tools@0.2.2-rc.3/src/batch.ts)，按 `agent.maxParallelToolCalls` 维护有界滚动池，空出名额即尝试启动下一调用，启动前重新判断并发资格。串行调用构成顺序边界，必须等待前面在途调用全部结束，执行完成后再启动后续调用。不同名称的安全工具可以并行，进行中的相同调用共享请求且不重复占用名额；结果按模型原始调用顺序及各自的 `tool_call_id` 回填，不受完成先后影响。

普通工具错误作为结果交给模型，不中断其他调用。取消或调度内部异常会停止启动排队调用，并等待已启动调用收束后向上传递原因，不提交迟到结果。QQ 任务外层仍通过取消边界立即结束等待，因此不响应取消的外部实现不会阻塞 `/STOP` 或会话队列；迟到的工具结果也不能继续生成回复。项目只归档最终问答，不引入 Harness 的完整工具事件持久化与回放机制。

`agent.completion.usage` 日志通过 `finalizing` 和 `finalizationReason` 标记收尾调用及其原因（`tool_round_limit` 或 `repeated_tool_calls`）；`agent.tool.result` 日志记录工具名、轮次、是否复用缓存、结果字符数和耗时，不记录工具参数或结果正文。并行搜索的耗时会重叠，不能直接相加作为总等待时间；工具日志按完成时间出现，模型收到的结果仍按原始调用顺序排列。

当前工具：

- `text_to_speech`：调用 MiniMax 生成 MP3，交给 QQ 转存后发送到当前群；支持按官方音色名称、ID 或自然描述选择音色，限制和配置见 [TTS 文档](../tts/README.md)。
- `web_search`：按配置选择 Provider 和回退顺序搜索互联网，见 [联网搜索](../search/README.md)。
- `web_fetch`：读取指定公开网页的标题与正文，见 [网页读取](../web-fetch/README.md)。
- `search_history`：通过 `scope` 选择独立的会话或群聊档案，查询范围由服务端当前会话限定，详见 [历史检索](./memory.md#按需查询历史)。
- `read_tool_result`：根据当前会话的结果 ID 查询已保存的完整工具结果，支持分页及文本定位，见 [按需读取](./tool-results.md)。

工具执行失败会作为工具结果交给模型处理。网页读取通过独立服务约束协议、目标地址、重定向、超时和响应大小，不提供登录态或任意请求方法。暂不开放任意 shell、文件系统或代码执行能力。

私聊没有群语音发送上下文，调用 `text_to_speech` 时会明确返回不支持，不会向群里发送消息。

同一轮工具语音和最终文字回复使用不同的 `msg_seq`，并共用 QQ 被动回复次数。短回复使用 Markdown，长回复分片为纯文本；额度不足时通过 `/MORE` 续发，见 [长回复与续发](../bot/conversations.md#长回复与续发)。语音配置和失败行为见 [TTS 文档](../tts/README.md)。

## 消息处理

QQ Webhook 在验签并接受事件后返回 HTTP `200` 和 `{ "op": 12 }`。`BotEventService` 在后台分发固定命令或调用 Agent。流式主回复逐步发送公开正文：私聊更新同一条原生流式消息，群聊按普通文本分片增量发送；静态短回复保留 Markdown，长回复使用纯文本分片，详见 [流式回复](./streaming.md)。固定命令和语音消息继续使用各自的消息类型。活跃上下文保存检查点，重启后按会话惰性恢复未过期的摘要与近期最终问答；队列和在途任务不恢复。成功完成的对话档案另存 `history.storageDir`，可通过 `search_history` 查询。

同一群成员或私聊会话按接收顺序执行，后续消息读取上一轮完成后的上下文。群聊免 @ 续聊的配置和平台权限见 [群聊续聊与私聊](../bot/conversations.md)。

发送 `/NEW` 或 `/CLEAR` 会等待清除当前群成员或私聊用户的会话档案，再清除摘要和近期消息并确认；群聊原始消息档案独立保留，该命令本身也可能作为收到的群消息归档。

## 图片消息

QQ 消息中的 `attachments` 图片会先交给独立的图片理解 Provider，再把图片描述作为不可信参考文本交给现有 Agent。图片 URL 只在处理当前消息时使用，不会写入会话记忆。图片理解失败时，Agent 使用不可用提示替代图片描述，并继续处理当前输入。接入关系见 [模型规格与 Provider](./models.md#当前接入关系)，支持范围和配置见 [图片理解](../vision/README.md)。
