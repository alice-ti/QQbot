# Agent 模型规格与 Provider

本文档说明模型规格的解析、请求内传递和预算计算，以及当前 Provider 的接线方式。记忆生命周期和上下文裁剪顺序见 [记忆与上下文](./memory.md)，配置字段与修改入口见 [配置说明](./configuration.md)。当前默认值以 [配置文件](../../../src/config/configuration.ts) 和 [模型规格解析实现](../../../src/modules/agent/models/agent-model.service.ts) 为准。

## 职责边界

| 组件                         | 职责                                                         |
| ---------------------------- | ------------------------------------------------------------ |
| `ConversationMemoryService`  | 按会话保存摘要和近期消息，不选择模型或推断模型容量           |
| `AgentModelService`          | 从当前配置及模型目录解析规格，生成只读的 `AgentModelProfile` |
| `ConversationContextService` | 使用规格中的输入预算组装和裁剪上下文                         |
| `ConversationSummaryService` | 使用同一规格中的摘要输入预算、摘要输出上限和模型标识请求摘要 |
| `AgentProvider`              | 接收消息、工具和本次调用选项，由具体实现转换为远端请求       |

`AgentModelProfile` 是上下文流程的预算依据。它包含模型标识、上下文容量、输出预留、摘要输出上限、安全余量，以及主回复和摘要各自的输入预算。记忆的隔离、保存和清除语义不取决于某个模型名称。

## 规格解析与校验

`AgentModelService.resolve()` 根据精确模型标识查找规格；同名显式配置优先于内置目录。自定义模型或覆盖内置条目时，必须同时提供上下文容量 `contextWindowTokens` 和模型最大输出容量 `maxOutputTokens`；原来只声明上下文容量的条目需要补齐。解析器不会根据模型名猜测容量，也不会联网发现规格。内置模型条目、容量和来源统一维护在 [模型规格解析实现](../../../src/modules/agent/models/agent-model.service.ts) 中，文档不另外维护副本。

`contextWindowTokens`、`maxOutputTokens` 和摘要输出上限必须是正安全整数，安全余量允许为零。输入预算不足或配置格式不合法时明确报错。解析器构造时也会校验当前配置，因此非法规格可能阻止应用启动。

主回复和工具收尾请求不发送 `max_tokens`，由服务商默认生成额度及模型能力决定输出长度；省略该参数不表示无限输出。输入预算中的 `outputTokenReserve` 来自模型的 `maxOutputTokens`，只用于预留生成空间，不作为主回复的请求参数。摘要仍使用独立的 `agent.summaryTokenLimit`，并受模型最大输出容量约束。预算计算为：

```text
outputTokenReserve = maxOutputTokens
inputTokenBudget = contextWindowTokens - outputTokenReserve - contextSafetyMarginTokens
summaryInputTokenBudget = contextWindowTokens - summaryTokenLimit - contextSafetyMarginTokens
```

两项输入预算都必须大于零。上下文预算覆盖序列化消息和工具定义，摘要输入也单独按完整请求检查。具体保留和裁剪顺序见 [一次请求如何组装上下文](./memory.md#一次请求如何组装上下文)。

## 一次请求固定规格

`AgentService.reply()` 在本次对话开始时调用解析器，生成冻结的规格对象。随后显式将它传给上下文组装、摘要流程、工具交互后的预算检查和最终回答。主回复使用规格中的模型标识；摘要额外传递摘要输出上限，避免同一次对话在处理中重新解析而混用模型或预算。

下一次对话会重新解析当时可读取的配置与当前会话选择。编辑部署配置仍需重新构建并重启应用；QQ 本地会话命令见下节。上下文与摘要服务在没有显式传入规格时也可自行解析，但正常 Agent 对话链路传递同一个对象。

## 会话级模型与思考选择

QQ 本地命令 `/MODEL` 查询当前及已登记模型，`/MODEL 模型名` 为当前会话选择模型，`/MODEL default` 恢复配置默认。只允许内置或显式登记且规格有效的模型；不能用命令切换服务商连接或凭据。

`/EFFORT none|low|high|max` 显式选择推理强度，`/EFFORT default` 恢复默认；不带参数时查看当前选择。`deepseek.reasoningEffort` 是可选部署默认值，省略时不发送 `reasoning_effort`，沿用服务商行为。`none` 表示关闭思考，其他值由当前适配器映射。

选择按现有群成员或私聊会话 key 隔离，不清除已保存的对话；在下一次 Agent 请求生效，同一次请求的模型、强度及预算保持冻结。摘要沿用该请求的模型和强度。设置只保存在有容量与空闲期限约束的进程内，重启恢复部署默认；活跃记忆检查点不保存这些设置。

## 当前接入关系

当前实现的具体关联如下：

- [AgentModule](../../../src/modules/agent/agent.module.ts) 将 `AGENT_PROVIDER` 绑定到 `DeepSeekProvider`，主回复与摘要共用这个注入入口。
- [AgentModelService](../../../src/modules/agent/models/agent-model.service.ts) 目前从 `deepseek.model` 和 `deepseek.modelProfiles` 解析模型及规格。配置命名空间仍与当前接入关联，尚无通用的 Provider 配置选择层。
- [DeepSeekProvider](../../../src/modules/agent/providers/deepseek.provider.ts) 从 `deepseek` 配置读取连接地址、凭据和超时，将调用选项中的模型与输出上限转换成远端协议字段。

主回复有正文接收器时使用服务商 SSE，摘要等未提供接收器的调用继续读取完整 JSON。思考内容仅用于模型内部工具交互，流式正文、取消和重试规则见 [流式回复](./streaming.md)。

| 当前配置键               | 用途                                                     |
| ------------------------ | -------------------------------------------------------- |
| `deepseek.apiKey`        | 当前适配器的凭据，由 `DEEPSEEK_API_KEY` 环境变量提供     |
| `deepseek.baseUrl`       | 文本与图片适配器使用的连接地址                           |
| `deepseek.model`         | 当前模型标识；文本对话按请求解析，图片适配器在构造时读取 |
| `deepseek.modelProfiles` | 按精确模型标识声明规格，同名条目覆盖内置规格             |
| `deepseek.timeoutMs`     | 当前文本与图片适配器的 HTTP 请求超时，单位为毫秒         |

`deepseek.timeoutMs` 作用于每次文本回复、摘要或图片理解请求，应为模型思考和响应传输留出时间。QQ 对话另受 `qq.taskTimeoutMs` 的整个任务时限约束；多次模型调用、工具执行和消息发送共用该时限，单次请求超时的延长不会重置任务计时。调整后需要重新构建并重启应用。

更换 Provider 时，需要同时确认模块绑定、连接配置、模型规格来源和调用选项的协议适配。仅修改模型字符串或规格目录不会自动替换 Provider；上下文预算也不能使不兼容的远端接口变得兼容。

图片理解通过独立的 `IMAGE_UNDERSTANDING_PROVIDER` 注入入口调用，当前由 [VisionModule](../../../src/modules/vision/vision.module.ts) 绑定到 `DeepSeekVisionProvider`。它在构造时读取相同命名空间中的连接与模型配置，但没有接收文本对话的 `AgentModelProfile`，也不使用上述摘要预算。图片理解结果作为文本进入后续上下文，详细行为见 [图片理解](../vision/README.md)。

联网搜索也有独立的 Provider 选择和调用配置。当前 DeepSeek Search 仅复用 `deepseek.apiKey`，连接地址与超时来自 `search.deepseek`，不读取 `deepseek.model` 或文本对话的规格快照。它返回的搜索结果作为工具文本参与主 Agent 后续调用，见 [联网搜索](../search/README.md)。
