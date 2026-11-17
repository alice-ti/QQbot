# Source 架构说明

本文档记录当前 `src/` 的职责边界、已发现的问题和后续调整顺序。业务 feature 统一放在 `src/modules/` 下，QQ Webhook 协议适配与 Bot 业务处理分别由独立模块负责。

## 当前职责

| 目录                   | 当前职责                                      | 评价                                           |
| ---------------------- | --------------------------------------------- | ---------------------------------------------- |
| `src/app.*`            | 根模块、启动配置、静态资源和全局中间件        | 合理，属于应用装配层                           |
| `src/modules/bot/`     | QQ 事件去重、后台任务、命令分发和 QQ API 调用 | 是核心 feature，但 `BotService` 职责过重       |
| `src/modules/music/`   | 音乐搜索和平台 provider                       | feature 边界清晰                               |
| `src/modules/tts/`     | Azure TTS 接入和 TTS HTTP 接口                | feature 边界清晰                               |
| `src/modules/jmcomic/` | 漫画下载、文件读取和漫画 HTTP 接口            | feature 职责清晰                               |
| `src/modules/ollama/`  | Ollama HTTP 接口和客户端调用                  | feature 职责清晰                               |
| `src/modules/webhook/` | QQ 回调入口、地址验证、请求验签和 ACK         | 注册 `/api/bot/webhook`，调用 Bot 业务 service |

## Webhook 与 Bot 的边界

QQ 对外回调地址保持为 `POST /api/bot/webhook`，由 `WebhookModule` 的 `WebhookController` 注册。它按 `op` 区分地址验证与事件推送，`WebhookService` 统一实现 Ed25519 签名及验签。

- `op: 13`：校验 `plain_token` 和 `event_ts`，返回 HTTP 200 和验证签名。
- `op: 0`：`WebhookSignatureGuard` 使用 headers 和原始请求体验签，成功后接受事件并返回 HTTP 200 和 `{ "op": 12 }`。

启动时通过 Nest 的 `rawBody: true` 保留原始字节。请求不再经过旧的签名中间件，也不通过 HTTP 在 controller 间转发。浏览器的 GET 请求不会匹配 POST 回调；已有 `GET /api/bot/test` 可用于检查可达性。

`WebhookModule` 导入 `BotModule` 并调用其导出的 `BotEventService`。业务 service 负责群消息校验、去重和后台处理，所有固定命令及 Agent 都不阻塞 ACK。`BotController` 保留已有测试接口。

后台任务和去重记录仅保存在进程内，正常关闭时等待任务完成。需要进程重启后恢复任务时，应引入持久化队列。协议、配置和错误响应见 [Webhook 文档](./features/webhook/README.md)。

## 需要继续处理的问题

### BotService 需要拆分

`src/modules/bot/services/bot.service.ts` 同时负责 access token、QQ HTTP 调用、文本消息、音乐卡片、语音文件上传和 TTS 业务编排。它已经成为多个 feature 的公共上帝 service，继续增加命令会使依赖和测试变得困难。

建议后续拆成：

- `QqApiService`：token、请求头、QQ API 基础调用；
- `QqMessageService`：文本、卡片、文件和语音消息；
- 各命令 handler：只编排命令输入、领域 service 和消息发送。

### 命令 handler 与 JMComic 领域边界重叠

`JmCommandHandler` 目前同时处理命令解析、下载结果查找、文件改名和 URL 拼接。文件路径和公开 URL 应由 JMComic feature 自己负责，handler 只保留命令解析和回复消息。

## 跨 feature 能力的放置规则

业务 feature 统一放在 `src/modules/<feature>/`。跨 feature 复用的组件再放入公共或基础设施目录：

```text
src/
  app.module.ts
  main.ts
  modules/
    bot/
    music/
    tts/
    jmcomic/
    ollama/
    webhook/
  common/
    middleware/
    audio/
  infrastructure/
    qq/
```

旧的 `src/middleware/` 签名实现已由 Webhook feature 内的 guard 和 service 替代。`AudioConverterService` 目前只由 bot 使用，暂不提前抽到公共目录。

## 建议迁移顺序

1. 拆分 `BotService` 的 QQ API 适配和消息用例。
2. 将 `JmCommandHandler` 中的文件查找、改名和 URL 拼接收回 JMComic feature。
3. 将音频转换等能力迁移到 `common/` 或 `infrastructure/`，仅在确实被多个 feature 复用时进行。
4. 需要跨进程恢复或扩容时，引入持久化任务和去重存储。

## 当前暂不调整的内容

- 保持现有 `/api/bot/webhook`、`/api/comic`、`/api/tts` 和 `/api/ollama` 路径。
- 不新增第二个外部 Webhook 地址，保持 QQ 配置使用 `/api/bot/webhook`。
- 不在目录迁移阶段同时改动 QQ 消息格式、第三方 provider 协议或下载脚本。
