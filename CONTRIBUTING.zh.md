# 参与 CrewDesk

欢迎从一次可以复现的体验问题开始。可以用中文或英文提交 Issue 和 PR。请使用虚构的数据，避免透露聊天内容、私人工作目录、模型密钥或设备地址。

## 在本机运行

推荐 Windows 和 Node.js 24，最低 22.12。在自己的 fork 上从 `main` 建分支。只做界面和自动化测试时无需真实密钥、模型权重、工作台或公网网关。

```sh
git clone https://github.com/chantellemah273-blip/CrewDesk.git
cd CrewDesk
npm ci
npm run dev
```

开发模式默认在 `http://localhost:5180` 提供 Vite 页面，代理到 `127.0.0.1:3320`。若设置了访问令牌，先访问开发页面同源的 `/api/login`。避免同时启动占用相同端口的生产服务。不要让测试连接个人正在使用的办公室。

## 从哪里读起

| 想改什么 | 入口 |
| --- | --- |
| 聊天、插话、任务排队和交接 | [编排器](server/orchestrator.ts) · [提示词和上下文](server/prompt.ts) · [协作回归](server/orchestrator.test.ts) |
| 工具、模型与审批 | [模型调用](server/providers/openai.ts) · [工具定义与执行](server/providers/localtools.ts) · [审批](server/approvals.ts) |
| 创建与外观 | [角色预设](server/presets/role-catalog.ts) · [创建窗口](client/src/components/NewChat.tsx) · [果冻头像](client/src/components/Avatar.tsx) |
| 会话、长期记忆和定时任务 | [会话](server/store.ts) · [记忆](server/bot-memory.ts) · [调度](server/routines.ts) |
| 语音与实时更新 | [通话服务](server/voice.ts) · [语音客户端](client/src/useVoiceCall.ts) · [事件](server/events.ts) · [状态](client/src/state.ts) |
| 可选创作工作台 | [网关桥接](server/minimax-bridge.ts) · [隔离测试](server/minimax-bridge.test.ts) |
| 访问与远程部署 | [本机访问](server/access.ts) · [远程网关](scripts/remote-crewdesk-proxy.mjs) · [启动回归](server/release.test.ts) |

## 提交前

- 保持严格 TypeScript。修改工具时同时核对模型实际收到的工具、运行时校验和提示词。尊重用户自定义的角色、记忆与技能。
- 修复问题请写能复现旧问题的行为测试。网络、派活、语音和 GPU 任务使用隔离数据与模拟服务，避免真实费用。测试不要依赖开发机器上已有的 `.env`、`data/` 或 `state/`。
- 执行 `npm run verify`。它依次运行 `npm run typecheck`、`npm test`、`npm run build`。必要时再执行 `npm audit`。Windows 专用行为请说明是否在 Windows 实测。
- 检查 `git diff --cached`，确认没有密钥、真实对话、上传文件、模型权重、日志或个人路径。界面改动附脱敏截图，录制模拟场景时请注明。
- 说明用户能观察到的差异、验证方式、仍需测试的设备和潜在兼容性影响。

[配置指南](docs/CONFIGURATION.zh.md) · [安全报告](SECURITY.zh.md#如何报告) · [行为准则](CODE_OF_CONDUCT.zh.md)
