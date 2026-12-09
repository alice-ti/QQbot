# Source 架构说明

业务模块统一放在 `src/modules/`，按能力划分职责。

## 当前职责

| 目录                      | 职责                                                         |
| ------------------------- | ------------------------------------------------------------ |
| `src/app.*`               | 根模块、启动配置和静态资源装配                               |
| `src/modules/webhook/`    | 唯一 QQ 回调入口、地址验证、原始请求体验签和 ACK             |
| `src/modules/bot/`        | QQ 事件校验、去重、续聊窗口、会话队列、命令分发和 QQ API     |
| `src/modules/agent/`      | 对话编排、模型规格、token 预算、滚动摘要、会话记忆和工具调用 |
| `src/modules/vision/`     | 独立的图片理解 provider，将图片转换为供 Agent 使用的文本参考 |
| `src/modules/tts/`        | MiniMax 语音合成、音频响应校验和 TTS HTTP 接口               |
| `src/modules/search/`     | 联网搜索 provider 选择、请求编排与失败降级                   |
| `src/modules/history/`    | 会话和群消息档案、文件持久化及范围隔离                       |
| `src/modules/rate-limit/` | 进程内请求限频与窗口管理                                     |

## 目录聚合与测试

模块根目录保留 Nest 装配入口，相关实现按业务职责聚合。单个单元测试与实现相邻；一个能力有多份场景测试时，将这些测试与工厂放在同级 `testing/` 中。目录只用于代码组织，不会为每个子目录新增 Nest 模块。

```text
src/modules/
├── agent/
│   ├── agent.module.ts
│   ├── runtime/              # 对话编排
│   │   ├── agent.service.ts
│   │   └── testing/          # 工具循环、取消、会话、图片等场景及 fixture
│   ├── context/
│   │   └── testing/          # 上下文裁剪、工具预算、模型规格场景
│   └── tools/
│       └── search-history/
│           ├── search-history.tool.ts
│           └── testing/     # 会话、群聊、结果预算场景及 fixture
├── bot/
│   ├── api/                  # QQ API 适配
│   ├── events/               # 事件入队、消息解析和内容归一化
│   ├── handlers/             # 本地命令与 Agent 调用
│   ├── conversations/        # 续聊窗口与任务队列
│   └── replies/              # 分片、发送及续发状态
└── history/
    ├── history.module.ts
    ├── conversation-history.service.ts
    ├── group-history.service.ts
    └── storage/              # 归档 IO、记录策略、配置和路径解析

test/
├── e2e/
│   ├── app/
│   ├── tts/
│   └── webhook/
│       └── fixtures/         # Webhook Nest application 与 mock
└── shared/                   # 单元测试与 e2e 共用的签名数据
```

`testing/` 中的工厂使用 `*.fixture.ts` 命名，生产构建和覆盖率收集都排除此目录。Jest 仍递归发现 `src/` 下的 `*.spec.ts`，e2e 单独从 `test/e2e/` 发现；目录调整不改变现有校验命令。

## Webhook 与 Bot

QQ 对外回调地址保持为 `POST /api/bot/webhook`，由 `WebhookController` 注册。

- `op: 13`：校验地址验证参数，返回 HTTP 200 和签名。
- `op: 0`：使用 headers 和未经修改的原始请求体验签，接受事件后立即返回 HTTP 200 和 `{ "op": 12 }`。
- 浏览器 GET 不匹配 POST 回调，`GET /api/bot/test` 可检查服务可达性。

`WebhookModule` 导入 `BotModule`，直接调用导出的 `BotEventService`，没有内部 HTTP 转发。群 @、全量群消息和私聊统一归一化处理；`GroupConversationService` 按群和成员管理免 @ 窗口。

同一会话按序执行，不同会话可以并行。`ConversationTaskService` 统一管理会话队列、停止控制器、单任务执行期限和任务清理；`BotEventService` 负责去重、唤醒、限频及任务入队。`BotMessageParserService` 负责协议归一化和群消息归档，`BotMessageHandlerService` 处理控制命令与 Agent 调用，`BotReplyService` 管理回复分片与发送。固定命令和模型调用均在后台执行，不阻塞 HTTP ACK。处理中的消息与成功消息分别去重，普通失败任务允许后续重新投递；主动取消和执行超时不重放旧请求。

任务执行时将会话停止信号与当前任务的期限信号通过 `AbortSignal.any()` 合并，下游仅接收只读 `signal`。任务边界保留一次 `runWithAbort` 以释放不支持取消的工作；QQ 凭据刷新保留独立等待取消，刷新本身仍可供后续请求使用。Agent、工具和 provider 直接 await 并透传原生 HTTP signal，不逐层重复 race。工具切换、缓存及记忆提交和消息发送前检查取消状态，保留原生 reason，区分主动停止与超时。

任务、去重、唤醒、待续发回复以及 Agent 近期上下文保存在进程内；会话与群消息档案通过 `HistoryModule` 写入本地文件。正常关闭会等待已接受任务；需要跨进程恢复或扩容时，应分别迁移队列、运行时状态和档案存储。

Agent 每次请求先解析模型规格，再由上下文服务按该规格的 token 预算选择近期消息，接近预算时生成滚动摘要。记忆和上下文层依赖本地消息及模型规格契约，供应商响应和 usage 由 provider 转换为本地类型；当前 provider 注册与配置解析的接线见 [模型规格与供应商接入](./features/agent/models.md)。摘要和近期消息仍属于进程内状态，具体生命周期和迁移方向见 [Agent 记忆与上下文](./features/agent/memory.md)。后续接入 Redis 或数据库时，应同时迁移摘要、近期消息、TTL、版本号和清除操作，避免只持久化原始消息而绕过当前上下文预算。

## 语音链路

群聊 `/TTS` 命令及 Agent 语音工具调用 `BotService.sendTTSMessage`：

1. `TtsService` 调用 MiniMax 同步语音 API，获取 MP3 临时链接。
2. `BotService` 将链接交给 QQ 群媒体上传接口，获取 `file_info`。
3. 使用当前消息的 `msg_id` 及递增的 `msg_seq` 发送语音和后续文字回复。

音频不写入本地文件。TTS HTTP 下载接口使用 MiniMax 的 hex 输出，在内存中解码为 MP3，不依赖公网文件服务。

## 维护边界

控制器负责协议适配，业务编排放在 service 或 handler，外部接口响应在各自 service 中转换为本地类型。配置通过 `ConfigService` 读取，外部调用设置超时，日志不输出密钥、完整请求对象或签名音频链接。

`BotService` 当前集中 QQ token、消息发送、引用文本读取和语音上传；`ReplyDeliveryService` 管理分片发送与暂存续发。继续扩展平台能力时，可进一步拆分 QQ API 适配与消息用例。

接口、配置和兼容变更应同步更新对应的 [feature 文档](./features/README.md)。
