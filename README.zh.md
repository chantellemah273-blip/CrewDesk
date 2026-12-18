# CrewDesk · 一个人的 AI 办公室

[English](README.md) · [英文联动预告 · 15 秒 MP4](docs/media/yaojing-preview.mp4) · [快速开始](#快速开始) · [配置模型](docs/CONFIGURATION.zh.md) · [语音](docs/VOICE-CALL.zh.md) · [手机访问](docs/REMOTE-ACCESS.zh.md) · [做图与视频](#接入-stagedesk)

从 [OpenGrokBot](https://github.com/Z4YT0N/OpenGrokBot) 出发，我做了一个能随时插话的多 Bot 办公室。接上 [StageDesk 无限画布](https://github.com/chantellemah273-blip/StageDesk)，还可以把聊天里的剧本交给 AI 导演。CrewDesk 是独立项目，与 xAI 无官方关联。

![CrewDesk 的果冻团队。你随时插话，它接着干活。](docs/media/banner-cn.png)

**你不用等 AI 写完，才能说下一句。** 在同一个私聊里，让总秘把工作交给文案。趁它还在写，问一句进度，再补一句新要求。你能看到谁接了活，标题和邀请也会先后回到这里。

![在 CrewDesk 私聊里派活给文案，中途追问、追加群邀请，随后收到两份结果](docs/media/work.gif)

<sub>真实界面，示例团队和脚本化模型回复。派活、前台插话、排队和回传均经过应用本身。演示经过剪辑，速度随模型和网络而变。[查看静态截图](docs/media/bot-done.png)</sub>

## 给每个同事选一张果冻脸

新建 Bot 时有 [14 种 SVG 造型](docs/media/jelly.png)。普通成员可分别选造型和配色，白鲸、云朵、四叶草、蝴蝶、水滴都能选。带弯角和尾巴的小恶魔有专属紫晶配色。分层高光让果冻有立体感，眼神跟着鼠标和输入光标走，戳一戳会回应，还有思考、跳舞等 8 种表情状态。[查看选择器](docs/media/picker-en.png)

## 先试一场天台电影夜

默认界面是英文，点展开侧栏顶部的「中」切换为中文，点 EN 切回。切换会刷新页面，通话结束后再切换。新办公室的白鲸叫 Assistant（总秘），默认跟随你的消息语言回复。点左上角 `＋`，给新 Bot 起名叫「文案」。回到总秘的私聊，依次发这三句话。

> 让文案给「天台电影夜」想一句海报标题。
>
> 写到哪儿了？
>
> 再写一句群邀请，周五晚七点半。

在文案工作时发后两句。**点「已发消息给 文案」可以看它们的交接原文**。临时追问走另一条对话通道，新的独立任务可以排队。明确要求停止或改向时，系统会尝试中止当前工作。外部服务已接受的任务可能仍会运行。

| 你还可以这样用 | 会发生什么 |
| --- | --- |
| 叫上调研和文案一起聊 | 群里用 `@名字` 点人，或者让系统按职责选人。普通 Bot 共享工具和技能，分别保留长期记忆。主 Bot 可查阅团队记忆。 |
| 戳一下头像，或者开始打字 | 果冻头像会跟随指针和输入光标。工作结束时，侧栏可以冒出简短气泡。[看看 14 种造型](docs/media/jelly.png) |
| 直接打个电话问进度 | 在私聊点麦克风。挂断后对话里只留一行通话记录，点进去看转写和动作回执。[语音配置](docs/VOICE-CALL.zh.md) |
| 「每周五下午五点，提醒我检查放映设备」 | Bot 可以直接安排或修改定时任务。在聊天顶部点头像，打开「定时任务记录」核对。到点执行需要服务在运行。 |
| 出门后用手机接着聊 | 配好自己的 HTTPS 入口，即可在浏览器访问同一个办公室，也能添加到主屏幕。[手机尺寸预览](docs/media/mobile-done.png) · [部署指南](docs/REMOTE-ACCESS.zh.md) |

## 试用共享技能

启动服务后，在仓库根目录另开终端运行 `npm run skills:examples -- --zh` 安装中文配方。去掉 `-- --zh` 即为英文。两套共用 ID，重复安装会保留已有 ID 或同名技能。默认不安装。

- `/竖屏分镜 把天台电影夜拆成 15 秒的 9:16 短片。`
- `/subtitles 第 23 到 48 帧显示“银幕亮起”，第 48 到 84 帧显示“星星入座”。`
- `/sourcecheck 从这份测试记录中找出可以公开的结论。`

除了 `/shotlist`、`/subtitles` 和 `/sourcecheck`，还可以通过办公室 API `PUT /api/team/skills/:id` 添加自己的工作流，提交 `name`、`description` 和 `body`，带上 `If-None-Match: *` 可防覆盖。普通 Bot 先看简短目录，需要时通过 `LoadSkill` 读取正文，默认每轮最多两份。内部 ID 为 `writer` 的隔离角色除外。[读编排与回归测试](CONTRIBUTING.zh.md)

## 快速开始

推荐 **Windows、Node.js 24 和 npm**，最低 Node.js 22.12。先用浏览器即可。文字对话不需要显卡、语音模型或创作工作台。默认使用 [DeepSeek API](https://api-docs.deepseek.com/zh-cn/)，模型调用可能产生费用。用其他接口请看[兼容模型配置](docs/CONFIGURATION.zh.md)。

> [!IMPORTANT]
> 这是为单人使用设计的工具。**普通 Bot 默认可以自动调用本机工具，包括写文件、运行命令和访问网络。** 建议先用普通系统账户和空工作目录试用。不要给陌生人共享入口，也不要向 Bot 提供不可信的脚本或指令。[权限与数据说明](SECURITY.zh.md)

### Windows

以下 PowerShell 命令适用于新安装。如果已下载并解压源码，进入项目目录后从复制配置文件这一步开始。

```powershell
git clone https://github.com/chantellemah273-blip/CrewDesk.git
cd CrewDesk
if (-not (Test-Path -LiteralPath .env)) { Copy-Item -LiteralPath .env.example -Destination .env }
notepad .env
```

在本机的 `.env` 中填入 `DEEPSEEK_API_KEY` 并保存。已有 `.env` 时直接编辑原文件。双击 **`Start-CrewDesk.cmd`**，首次启动会安装依赖、构建并打开浏览器。保持终端窗口运行。

### 手动启动

在项目根目录创建 `.env`，内容参考 [.env.example](.env.example)。完成配置后运行以下命令。

```sh
npm ci
npm run build
npm start
```

打开 [http://127.0.0.1:3320](http://127.0.0.1:3320)。如需桌面窗口，构建后关闭之前的服务，再运行 `npm run desktop`。Electron 在首次使用时可能需要下载运行时。部分系统工具和远程启动器依赖 Windows。

**开机后第一件事**可以先发一句「你好」。界面能打开说明本地应用已启动，收到模型的正常回复才说明接口也配好了。[启动故障排查](docs/CONFIGURATION.zh.md#常见问题)

## 数据放在哪里

- 首次启动根据 [team.example.json](team.example.json) 初始化 `data/team.json`，默认工作目录是 `workspace/`。修改配置后重启服务，已存在的团队不会被新模板覆盖。
- 聊天、上传、Bot 记忆和通话记录保存在本机。**模型会收到任务所需的上下文**，语音、联网和外接工具有各自的数据流。详见[安全说明](SECURITY.zh.md)。
- 默认「清理上下文」会清掉当前会话消息、相关通话及失去引用的上传文件，保留长期记忆、项目记录和日志。删除 Bot 则会清理它的记忆及关联数据。请先确认要保留的内容。
- 快捷键包括 `Ctrl+K` 搜索、`Ctrl+B` 收放侧栏和 `Ctrl+Shift+G` 建群。Mac 键盘可用 `⌘K`、`⌘B` 和 `⌘G`。

## 参与开发

```sh
npm run dev        # 启动 API 和 Vite
npm run verify     # 类型检查、回归测试、生产构建
```

[贡献指南](CONTRIBUTING.zh.md) · [报告问题](https://github.com/chantellemah273-blip/CrewDesk/issues/new/choose) · [安全报告](SECURITY.zh.md#如何报告) · [行为准则](CODE_OF_CONDUCT.zh.md)

CrewDesk 基于 [Z4YT0N/OpenGrokBot](https://github.com/Z4YT0N/OpenGrokBot) 开发，感谢 Mahmoud Amr（FortuneCode）。代码采用 [MIT 许可](LICENSE)。界面使用的站酷小薇字体子集遵循 [SIL OFL 1.1](client/src/fonts/OFL-ZCOOL-XiaoWei.txt)。本项目独立开发，与模型服务商无官方关联。

## 接入 StageDesk

> 「就用‘银幕亮起，星星入座’这句。做一张天台海报，再拍个 5 秒片头，灯串一盏盏亮起来。」

**接上「曜境」本地无限画布，Bot 就能自己做图、改图、做视频，做完把成品发回聊天。** 你可以在聊天里看进度，也可以打开对应画布，查看参考图、镜头和制作节点。复杂镜头还能先用 3D 白模排站位、试运镜。

![CrewDesk 与曜境的联动预告。示例项目展示从聊天需求到 3D 舞台和画布节点的过程](docs/media/studio-preview.gif)

<sub>15 秒概念预告使用模拟网关、曜境白模预演和原创三维样片，展示联动流程。海报和片头是预制示例。本仓库包含 Bot 和[桥接代码](server/minimax-bridge.ts)。曜境、ComfyUI 和模型权重需另行准备。[StageDesk（曜境）已独立开源](https://github.com/chantellemah273-blip/StageDesk)。[联动范围与配置](docs/STUDIO.zh.md)</sub>
