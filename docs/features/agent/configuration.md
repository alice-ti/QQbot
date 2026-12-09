# Agent 与记忆配置

本文索引对话编排、近期记忆和本地档案使用的配置键，说明其职责与修改影响。记忆机制见 [Agent 记忆与上下文](./memory.md)，模型选择与规格解析见 [模型规格与预算](./models.md)。

## 取值来源与修改方式

[configuration.ts](../../../src/config/configuration.ts) 声明应用当前的默认配置。各 service 从 `ConfigService` 读取相应配置，缺省时的回退与校验以消费该字段的实现为准。本文不复制数值默认表或使用默认值计算预算，避免与源码形成多个配置来源。

非敏感参数在配置文件中维护，密钥由环境变量提供；模型接入的配置命名和环境变量见 [当前模型接线](./models.md#当前接入关系)。修改配置文件后需要重新构建并重启应用，目前没有管理配置热更新的接口。

## 对话与上下文配置

| 配置键                            | 含义与影响                                                                               |
| --------------------------------- | ---------------------------------------------------------------------------------------- |
| `agent.maxToolRounds`             | 允许执行工具的轮次上限；收尾文本请求不占工具轮次。要求为正安全整数                       |
| `agent.outputTokenLimit`          | 主回复的请求输出上限；实际有效值还受模型最大输出约束                                     |
| `agent.summaryTokenLimit`         | 摘要请求输出与摘要文本裁剪上限；实际有效值还受模型最大输出约束                           |
| `agent.contextSafetyMarginTokens` | 主回复和摘要输入预算中预留的安全余量，要求为非负安全整数                                 |
| `agent.summaryTriggerRatio`       | 已组装输入占预算达到何种比例时尝试摘要，取值须大于零且不大于一；历史放不下时也可触发摘要 |

轮次逻辑由 [AgentService](../../../src/modules/agent/runtime/agent.service.ts) 使用；预算有效值由 [AgentModelService](../../../src/modules/agent/models/agent-model.service.ts) 解析；摘要触发由 [ConversationContextService](../../../src/modules/agent/context/conversation-context.service.ts) 决定。预算关系与请求内规格固定规则统一见 [模型规格与预算](./models.md)。

## 近期记忆配置

| 配置键                 | 含义与影响                                                                                            |
| ---------------------- | ----------------------------------------------------------------------------------------------------- |
| `memory.maxMessages`   | 每个会话保留的近期消息条数；用户消息和 assistant 消息各计为一条，不能等同于对话轮数或本次请求发送数量 |
| `memory.maxSessions`   | 进程内最多保留的会话数量，超出后按最近访问时间淘汰                                                    |
| `memory.idleTimeoutMs` | 会话空闲过期时长，单位为毫秒，后续读取记忆时执行过期清理                                              |

以上字段由 [ConversationMemoryService](../../../src/modules/agent/memory/conversation-memory.service.ts) 在构造时读取。QQ 的免 @ 窗口属于 `qq.groupFollowUpMs`，与记忆过期相互独立，详见 [群聊续聊与私聊](../bot/conversations.md)。

## 档案配置

会话和群聊分别使用 `history` 与 `groupHistory` 命名空间。它们的隔离、检索和删除语义见 [档案生命周期与存储](./memory.md#档案生命周期与存储)。

| 会话配置键                     | 含义与影响                                                             |
| ------------------------------ | ---------------------------------------------------------------------- |
| `history.storageDir`           | 会话问答档案目录，支持相对或绝对路径                                   |
| `history.retentionMs`          | 会话档案记录的保留时长，单位为毫秒                                     |
| `history.maxTurnsPerSession`   | 每个会话最多保留的用户输入与最终回复对数                               |
| `history.maxSessions`          | 最多保留的会话档案数量                                                 |
| `history.maxSessionBytes`      | 单份会话档案的字节上限                                                 |
| `history.maxMessageCharacters` | 每条用户输入或最终回复的 Unicode 码点上限                              |
| `history.searchTokenLimit`     | `search_history` 序列化结果的估算 token 上限，同时适用于会话和群聊检索 |

| 群聊配置键                          | 含义与影响                                             |
| ----------------------------------- | ------------------------------------------------------ |
| `groupHistory.storageDir`           | 实际收到的群消息档案目录，支持相对或绝对路径           |
| `groupHistory.retentionMs`          | 群消息记录的保留时长，单位为毫秒                       |
| `groupHistory.maxMessagesPerGroup`  | 每个群最多保留的消息条数                               |
| `groupHistory.maxGroups`            | 最多保留的群档案数量                                   |
| `groupHistory.maxGroupBytes`        | 单份群档案的字节上限                                   |
| `groupHistory.maxMessageCharacters` | 单条群消息正文的 Unicode 码点上限                      |
| `groupHistory.maxPendingMessages`   | 群消息待处理写入数量上限，超出时拒绝本次归档并记录告警 |

路径与容量校验见 [history-archive.config.ts](../../../src/modules/history/storage/history-archive.config.ts)，业务入口见 [ConversationHistoryService](../../../src/modules/history/conversation-history.service.ts) 和 [GroupHistoryService](../../../src/modules/history/group-history.service.ts)，检索结果预算见 [SearchHistoryTool](../../../src/modules/agent/tools/search-history/search-history.tool.ts)。存储容量与保留时长要求为正安全整数；正文裁剪和容量淘汰会影响后续可检索的完整性。

两个存储目录必须互不包含，并位于公开上传目录之外。相对路径的定位方式、持久化目录权限、部署示意和旧档案迁移统一见 [操作指南](../../operations.md#环境配置)。
