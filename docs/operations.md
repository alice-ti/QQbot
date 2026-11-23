# 操作指南（自用）

## 环境配置

环境变量示例见根目录 `.env.example`。QQ 的 `QQ_APPID`、`QQ_SECRET` 必填，智能对话和图片理解配置 `DEEPSEEK_API_KEY`，需要语音时配置 `MINIMAX_API_KEY`。MiniMax 的模型、音色和超时见 [语音文档](./features/tts/README.md)，图片理解见 [图片理解文档](./features/vision/README.md)，群聊权限和免 @ 续聊见 [对话文档](./features/bot/conversations.md)。

语音由 MiniMax 生成 MP3 链接并交给 QQ 转存，部署服务器无需音频转换工具、本地音频目录或 Python 下载环境。调整配置后重新构建并重启应用；`.env` 不提交到仓库。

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
