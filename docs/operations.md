# 操作指南（自用）

## 运行环境

构建、测试和运行统一使用 Node.js `^22.22.3 || ^24.15.0 || >=26.0.0`，建议 Node.js 24 LTS `>=24.15.0`。最低版本要求与锁定的 NestJS、构建及静态检查依赖保持一致；部署前使用 `node --version` 确认版本，并通过 pnpm 安装依赖。

## 环境配置

环境变量示例见根目录 `.env.example`。`.env` 保存 QQ、DeepSeek、MiniMax、Tavily 的密钥。端口、模型、音色、超时、会话窗口、上下文 token 预算和搜索策略等非敏感默认值统一位于 `src/config/configuration.ts`；修改配置后重新构建并重启。MiniMax 的模型、音色和超时见 [语音文档](./features/tts/README.md)，图片理解见 [图片理解文档](./features/vision/README.md)，群聊权限和免 @ 续聊见 [对话文档](./features/bot/conversations.md)。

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
