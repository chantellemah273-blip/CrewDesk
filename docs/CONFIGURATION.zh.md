# 配置 CrewDesk

[返回首页](../README.zh.md) · [权限和数据流](../SECURITY.zh.md) · [语音](VOICE-CALL.zh.md) · [曜境](STUDIO.zh.md)

## 第一次启动

从仓库根目录运行。推荐 Node.js 24，最低 22.12。用 `node --version` 和 `npm --version` 检查环境。先装依赖 `npm ci`，再执行 `npm run build` 和 `npm start`。Windows 也可以双击 `Start-CrewDesk.cmd`。

没有模型密钥时也能打开界面、查看预设和创建 Bot。实际对话需要可用的模型服务。首次启动默认创建一个主 Bot「Assistant」，从 [team.example.json](../team.example.json) 初始化配置。已有的 `data/team.json` 优先于模板。旧安装如果只有根目录 `team.json`，服务会继续使用它。

### 使用 DeepSeek

在根目录将 [.env.example](../.env.example) 复制为 `.env`，在本地编辑 `DEEPSEEK_API_KEY`。密钥从 [DeepSeek 开放平台](https://platform.deepseek.com/) 获取。内置 `deepseek` 配置使用 `https://api.deepseek.com` 和 `deepseek-flash`。参阅 [API 接入说明](https://api-docs.deepseek.com/zh-cn/) 与 [计费说明](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/)。

运行时优先使用进程中已存在的环境变量。在团队配置里为某个提供商保存的 `apiKey` 优先于该提供商的环境变量。修改 `.env` 后要重启服务。

### 使用其他 Chat Completions 兼容接口

先启动一次生成配置文件，停止服务。用本地编辑器打开 `data/team.json`，保留已有内容，做以下两处修改。修改完成后保存为 UTF-8 并重新启动。**不要把包含真实密钥的配置放进模板、聊天、Issue 或提交。**

1. 在 `providers` 对象里增加一个独立的 `local` 条目。以下只展示这一部分。把 `your-model-id` 换成已安装或已开通的实际模型名。地址写到基础路径，CrewDesk 会追加 `/chat/completions`。

```json
{
  "local": {
    "kind": "openai",
    "label": "Local model",
    "baseUrl": "http://127.0.0.1:11434/v1",
    "models": ["your-model-id"]
  }
}
```

2. 在 `agents` 数组中找到 `"isPrimary": true` 的 Bot，保留其他字段，只替换以下两个字段。

```json
{
  "provider": "local",
  "model": "your-model-id"
}
```

若服务要求密钥，在该提供商对象中填写 `apiKey`。它会以明文留在本机的团队文件中。外部接口应使用 HTTPS，地址中不能携带账号、密钥、查询参数或片段。请勿复用内置的 `deepseek` 标识来接普通兼容服务。

新建的 Bot 会继承主 Bot 当前使用的提供商和模型。已存在的同事保留各自配置。建议先测试纯文字，再试派活。模型需要支持工具调用才能派活或使用本机工具。联网、思考、图片理解和语音协议因提供商而异。仅配置一个本地文字模型无法启用完整的[语音通话](VOICE-CALL.zh.md)。

## 目录与设置

| 项目 | 作用 |
| --- | --- |
| `workspace/` | 新办公室默认工作目录，适合先放测试素材。该路径不限制命令行权限。 |
| `data/team.json` | 团队、模型、工作目录、共享技能与审批规则。 |
| `data/conversations/`、`data/uploads/` | 会话和上传。删除或清理会话会回收失去引用的附件。 |
| `data/bots/<id>/` | 每个 Bot 的长期记忆、项目记录与日志。主 Bot 可通过记忆工具查阅其他成员记录。 |
| `data/voice/`、`data/routines.json` | 通话转写与回执、日程和执行记录。定时任务可由 Bot 在对话中直接管理，不必改文件。 |
| `state/` | 可选语音模型、远程入口配置与运行状态。 |

`PORT` 默认 `3320`。本机启动器固定使用 `127.0.0.1`，默认不启动远程服务。`CREWDESK_TOKEN` 可为本机页面增加访问令牌。设置后在页面输入，程序重启会使本机登录会话失效。远程访问请先读[部署说明](REMOTE-ACCESS.zh.md)。

需要隔离测试时，可以用 `CREWDESK_DATA` 指向新的绝对目录，并用 `CREWDESK_TEAM` 指向其中独立的 `team.json`。新建测试办公室会在该数据目录旁创建同名加 `-workspace` 的工作目录。不要把两个运行中的实例指向同一份数据。

## 常见问题

**浏览器能打开，消息发不出去。** 检查密钥是否保存在项目根目录的 `.env`，文件名是否被系统补了 `.txt`。保存后重启。若返回 HTTP 401，核对密钥和接口。遇到 429，查看服务商额度和频率限制。

**3320 被占用。** 同一个应用实例只需启动一次。关闭先前的服务，或换用空闲端口。远程启动器固定使用 3320，不能直接跟随自定义端口。

**PowerShell 阻止运行 npm。** 在 Windows 可运行 `npm.cmd ci`、`npm.cmd run build` 和 `npm.cmd start`。也可以用仓库根目录的 .cmd 启动器。

**桌面窗口没有打开。** 先试浏览器启动。Electron 首次启动需要获取匹配的运行时。可在根目录运行 `npm exec -- install-electron` 单独检查下载过程。参见 [Electron 安装说明](https://www.electronjs.org/docs/latest/tutorial/installation)。

**没有画图入口。** 默认安装只启用当前可用的工具。图片与视频制作需要[单独接入曜境](STUDIO.zh.md)。日常聊天无需安装它。
