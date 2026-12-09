# 项目文档

根目录的 [`AGENTS.md`](../AGENTS.md) 记录开发时必须遵守的核心约束。本目录用于维护架构、业务、接口和运维等详细内容。

## 文档结构

- [`operations.md`](./operations.md)：环境变量、部署、反向代理、进程管理和故障处理。
- [`architecture.md`](./architecture.md)：`src/` 目录职责、模块边界和后续迁移顺序。
- [`development.md`](./development.md)：代码规模、嵌套限制、拆分原则和本地校验命令。
- [`features/`](./features/)：按业务 feature 子目录维护业务代码说明。

业务文档统一放在 `features/<feature>/` 下。当前 feature 与源码目录对应关系如下：

| Feature   | 源码目录                 | 文档目录                                                 |
| --------- | ------------------------ | -------------------------------------------------------- |
| QQ 机器人 | `src/modules/bot/`       | [`features/bot/`](./features/bot/)                       |
| TTS       | `src/modules/tts/`       | [`features/tts/`](./features/tts/)                       |
| Webhook   | `src/modules/webhook/`   | [`features/webhook/`](./features/webhook/)               |
| Agent     | `src/modules/agent/`     | [`features/agent/`](./features/agent/)                   |
| 历史档案  | `src/modules/history/`   | [`features/agent/memory.md`](./features/agent/memory.md) |
| 联网搜索  | `src/modules/search/`    | [`features/search/`](./features/search/)                 |
| 网页读取  | `src/modules/web-fetch/` | [`features/web-fetch/`](./features/web-fetch/)           |
| 图片理解  | `src/modules/vision/`    | [`features/vision/`](./features/vision/)                 |

Agent 相关文档分为 [对话入口](./features/agent/README.md)、[记忆与上下文机制](./features/agent/memory.md)、[模型规格与供应商接入](./features/agent/models.md) 和 [配置索引](./features/agent/configuration.md)。模型容量和配置默认值以关联源码为准，业务机制文档通过链接引用其定义。

请求失败、重试与观测见 [工具契约与请求恢复](./features/agent/reliability.md)；完整工具结果的私有存储和分页查询见 [工具结果按需读取](./features/agent/tool-results.md)。

模型 SSE 与 QQ 增量发送见 [流式回复](./features/agent/streaming.md)；指定网页正文读取见 [网页读取](./features/web-fetch/README.md)。

每个 feature 目录可以继续按主题拆分，例如 `commands.md`、`flow.md`、`configuration.md` 和 `api.md`。不要把不同 feature 的业务规则混在同一个文档中。

## 文档规则

- 使用清晰、稳定的中文标题和小节；涉及代码、命令、环境变量时使用代码块。
- 记录当前行为和适用版本，过期内容要及时修订或标记。
- 机制、供应商接入、配置和运维分别说明；机制文档依赖代码中的本地契约，供应商专属配置集中在对应接入说明。当前默认值链接配置源码，避免跨文档重复抄写。
- 业务规则、接口或部署方式变更时，在同一变更中更新对应文档。
- 只记录变量名、占位符和示例值，禁止提交真实密钥、令牌、签名 secret 或个人路径。
