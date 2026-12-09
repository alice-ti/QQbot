# QQ Webhook

- 源码：`src/modules/webhook/`
- 对外入口：`POST /api/bot/webhook`，由 `WebhookController` 注册。
- 配置：`QQ_SECRET` 用于密钥派生，`QQ_APPID` 用于机器人身份配置。
- 依据：[Webhook 方式](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/webhook.html)、[签名算法](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/interface-framework/sign.html)、[Payload 定义](https://bot.q.qq.com/wiki/develop/api-v2/dev-prepare/event-emit/payload.html)。

## 回调地址验证

QQ 使用 `op: 13` 验证回调地址。请求示例：

```json
{
  "op": 13,
  "d": {
    "plain_token": "token-from-qq",
    "event_ts": "1725442341"
  }
}
```

该分支不要求普通事件使用的签名 headers；先检查 payload，再用 Bot Secret 重复补齐并截取前 32 字节作为 Ed25519 seed，对 `event_ts + plain_token` 签名。返回 HTTP 200：

```json
{
  "plain_token": "token-from-qq",
  "signature": "hex-encoded-ed25519-signature"
}
```

缺少字段、字段类型错误或空字符串返回 400。只有明确的 `op: 13` 才进入验证分支，普通事件不能通过携带 `plain_token` 绕过验签。

## 事件通知与 ACK

普通通知使用 `op: 0`，必须携带 `X-Signature-Ed25519` 和 `X-Signature-Timestamp`。Nest 在启动时启用 `rawBody: true`，`WebhookSignatureGuard` 使用时间戳的 UTF-8 字节与 `req.rawBody` 拼接后验签；不得使用解析后重新序列化的 JSON。缺失 headers、签名错误或请求体被改动返回 401。

验签成功后，`WebhookController` 校验事件并交给 `BotEventService`。支持的消息先检查参数、去重并提交后台任务，然后返回 HTTP 200：

```json
{ "op": 12 }
```

重复事件和暂不处理的事件类型同样返回 ACK。格式错误的事件返回 400。按用户限频拒绝的事件也返回 ACK，不启动 Agent 或语音服务，首次超限在后台发送等待提示。`/STOP` 的取消动作在接收时立即执行，确认回复仍在后台发送；其他固定命令和 Agent 也在后台执行，通过 QQ 消息 API 回复，不占用 HTTP 回调响应时间。

支持 `GROUP_AT_MESSAGE_CREATE`、`GROUP_MESSAGE_CREATE` 和 `C2C_MESSAGE_CREATE`。有效群消息先按 [群档案规则](../agent/memory.md#按需查询历史)归档，再按发言成员检查 @ 唤醒及续聊窗口；未满足回复条件时仍返回 ACK。私聊校验 `author.user_openid` 后调用独立单聊回复接口。接收规则和 QQ 平台配置见 [群聊续聊与私聊](../bot/conversations.md)。

## 模块边界与运行限制

- `WebhookController`：唯一的回调路由、payload 校验、地址验证响应与 ACK。
- `WebhookSignatureGuard`：普通事件的请求签名校验。
- `WebhookService`：统一的 Ed25519 密钥派生、签名和验签。
- `BotEventService`：消息去重、接收规则与限频、会话任务入队和错误日志；参数校验与归一化交给 `BotMessageParserService`，后台业务由 `BotMessageHandlerService` 执行，职责见 [Bot 模块](../bot/README.md)。

`WebhookModule` 导入 `BotModule`，调用其导出的 `BotEventService`；没有 controller 间的 HTTP 转发。旧的两套签名中间件已经移除。

后台任务及去重记录保存在内存中。去重键包含消息场景、群或用户 ID 及消息 ID；业务执行失败后允许重新投递，主动取消和执行超时的旧事件不重放。具体去重和任务边界见 [Bot 消息处理](../bot/README.md#消息处理)。应用正常关闭时等待已接受任务结束。进程崩溃或重启会丢失内存状态；需要重启后恢复任务时应接入持久化队列。

浏览器直接访问发送 GET，因此 `GET /api/bot/webhook` 返回 404。可使用已有的 `GET /api/bot/test` 检查服务是否可达；QQ 回调地址继续配置 `/api/bot/webhook`。

## 验证

单元测试覆盖官方公开示例的签名结果、使用 Node crypto 签名的原始消息及篡改后的消息。e2e 使用正式模块装配、`/api` 前缀和真实签名服务，覆盖地址验证、请求验签、ACK、慢命令、Agent 和重复投递；QQ、TTS 和其他外部调用使用 mock。
