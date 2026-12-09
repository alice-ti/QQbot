# Feature 文档

本目录按业务 feature 管理文档，每个子目录对应一个主要源码模块。文档说明业务行为、处理流程、外部依赖、配置和接口约定；通用开发规范仍以根目录 [`AGENTS.md`](../../AGENTS.md) 为准。

## 目录

- [`bot/`](./bot/)：QQ 消息接收、命令分发和机器人编排。
- [`tts/`](./tts/)：文本转语音和音频处理。
- [`webhook/`](./webhook/)：Webhook 回调和签名校验。
- [`agent/`](./agent/)：对话编排、会话记忆和受控 Agent 工具；进一步区分 [记忆机制](./agent/memory.md)、[模型接入](./agent/models.md) 与 [配置索引](./agent/configuration.md)。
- [`vision/`](./vision/)：QQ 图片附件理解和视觉模型 provider。
- [`search/`](./search/)：Agent 联网搜索及 provider 降级。
- [`agent/memory.md`](./agent/memory.md)：由 `src/modules/history/` 提供的会话与群消息档案及其检索语义。

新增业务模块时，同时创建对应的 feature 子目录和入口 README；业务细节再按主题拆分为独立 Markdown 文件。
