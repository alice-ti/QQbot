# 操作指南（自用）

## 运行环境

构建、测试和运行统一使用 Node.js `^22.22.3 || ^24.15.0 || >=26.0.0`，建议 Node.js 24 LTS `>=24.15.0`。最低版本要求与锁定的 NestJS、构建及静态检查依赖保持一致；部署前使用 `node --version` 确认版本，并通过 pnpm 安装依赖。

## 环境配置

环境变量示例见根目录 `.env.example`。`.env` 保存 QQ、DeepSeek、MiniMax、Tavily 的密钥。端口、模型、音色、超时、会话窗口、模型上下文窗口与安全余量、历史档案和搜索策略等非敏感默认值统一位于 `src/config/configuration.ts`；修改配置后重新构建并重启。MiniMax 的模型、音色和超时见 [语音文档](./features/tts/README.md)，图片理解见 [图片理解文档](./features/vision/README.md)，群聊权限和免 @ 续聊见 [对话文档](./features/bot/conversations.md)。

输入预算由所选模型规格中的上下文窗口减去有效输出上限和安全余量计算。内置规格精确识别 `deepseek-v4-pro`、`deepseek-flash`、`deepseek-v4-flash`、`deepseek-v4-flash-vision-exp`，窗口均保守按 1,000,000 token 计算；默认输出 2,048、安全余量 8,192。其他模型在 `deepseek.modelProfiles` 中按模型名声明，例如 `{ 'custom-model': { contextWindowTokens: 128_000, maxOutputTokens: 8_192 } }`；未知且未配置规格的模型会明确报错。主回复和摘要输出分别受配置上限及模型最大输出限制，摘要的完整序列化输入同样检查窗口预算。应用不在启动时联网发现规格，也不再读取全局 `deepseek.contextWindowTokens`，详见 [模型规格与上下文](./features/agent/memory.md#模型规格与上下文)。

每次对话请求解析并固定一次模型及上下文规格，摘要、工具交互和最终回答沿用同一规格，下一次请求再读取当前配置。此行为不提供热切换管理接口；修改 `src/config/configuration.ts` 后仍需重新构建并重启服务。

会话档案保存机器人参与的用户消息与最终回复，群聊档案独立保存 QQ 实际推送的群消息。`search_history` 用 `conversation` 或 `group` 范围按需查询两者；近期上下文和摘要仍保存在内存中。需要积累群内所有成员的新消息时，群主须允许全量接收并订阅 `GROUP_MESSAGE_CREATE`；QQ 公开群接口未提供已确认的批量历史回溯能力，未收到的旧消息无法自动补全。

`history.storageDir` 默认是 `qq-bot-data/history`，`groupHistory.storageDir` 默认是 `qq-bot-data/group-history`；两个目录必须独立且不能互相包含。相对路径以运行入口目录的父级为基准，通过模块位置定位，不受 PM2 的工作目录影响。将构建后的 `dist` 部署为 `qq-bot` 时，首次写入对应档案会创建以下目录：

```text
部署目录/
├── qq-bot/
│   ├── main.js
│   └── modules/
└── qq-bot-data/
    ├── history/
    │   └── <会话哈希>.json
    └── group-history/
        └── <应用与群哈希>.json
```

在项目内运行 `src/main.ts` 或 `dist/main.js` 时，两类档案都位于项目根目录的 `qq-bot-data/` 下。自定义相对路径也按上述基准解析，绝对路径直接使用。部署时将档案目录置于可写的持久化存储上，重启后继续使用同一路径；不要放入 `/uploads`、静态资源目录或其他公网下载路径。档案适用于单进程，目录权限应限应用运行用户访问，备份按相同访问范围与保留要求管理。默认均保留 7 天，会话最多 500 轮及 4 MiB，群聊最多 2,000 条及 8 MiB；具体配置见 [历史检索说明](./features/agent/memory.md#按需查询历史)。`/NEW`、`/CLEAR` 只重置当前会话，群档案独立保留。该能力不需要新增环境变量或外部数据库。

已有部署中旧的工作目录下 `data/history` 不会自动迁移。需要保留旧档案时，可在停服后将其复制或移动到新目录，或者将 `history.storageDir` 设置为旧档案目录的绝对路径，再重新构建并启动服务。

语音由 MiniMax 生成 MP3 链接并交给 QQ 转存，部署服务器无需音频转换工具、本地音频目录或 Python 下载环境。调整配置后重新构建并重启应用；`.env` 不提交到仓库。

`POST /api/tts/synthesize` 无需额外的接口访问凭据，服务端使用已有的 `MINIMAX_API_KEY` 调用 MiniMax，调用方不需要发送该密钥。未配置 MiniMax 密钥时返回 503；接口默认共享每 60 秒 6 次额度，超限返回 429 和 `Retry-After`。通过 HTTPS 调用，配置与示例见 [TTS 文档](./features/tts/README.md)。

QQ 普通消息默认按用户每 60 秒 6 条限频，停止命令始终有效；相关配置位于 `qq.userRateLimitMax` 和 `qq.userRateLimitWindowMs`，规则见 [对话文档](./features/bot/conversations.md)。这些计数仅保存在单个进程中。

## `Nginx` 配置

```nginx
# 安装Nginx
yum install -y nginx

# 启动Nginx
systemctl start nginx

# 设置Nginx开机自启
systemctl enable nginx

# 检查Nginx状态
systemctl status nginx
```

## `pm2` 常用命令

```bash
# 重启指定的应用（通过应用名称）
pm2 restart app-name

# 重启指定的应用（通过进程ID）
pm2 restart 0

# 使用 PM2 启动dist目录下的应用
pm2 start dist/main.js --name "nestjs-app"
```
