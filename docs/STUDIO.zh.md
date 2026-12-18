# CrewDesk × 曜境 · 从一句话到一条片子

[返回首页](../README.zh.md) · [查看 15 秒预告](media/studio-preview.gif)

**本次开放的是 CrewDesk 的 Bot 和媒体桥接代码。** [StageDesk（曜境）](https://github.com/chantellemah273-blip/StageDesk) 是独立开源的本地创作工作台。当前仓库不包含工作台服务、画布前端、ComfyUI、工作流或模型权重。

## 把刚才的电影夜接着做下去

假设文案已经给了标题「银幕亮起，星星入座」。在已接好曜境的办公室里，可以分两次说。

> 画一张天台电影夜的横版海报。远处有城市的灯，近处有一把空椅子。先让我看看构图。

> 沿用刚才那张图，做一段 5 秒的 16:9 开场。镜头从椅背后慢慢推向银幕，灯串一盏盏亮起来。

Bot 可把任务、画幅和参考素材交给画布导演。制作卡会展示收到的工作台状态。画布上的图片、视频由工作台生成并保存，CrewDesk 通过桥接在聊天中展示结果。已有画布可以继续使用。若有多个参考素材，请明确指出要沿用的那一张。

复杂镜头可以按需增加 **3D 舞台**。先用白模排人物位置，试机位和镜头起止，再把参考帧或动作、深度控制信息用于合适的工作流。普通生图无需经过这一步。

## 如果你已经有兼容工作台

在 CrewDesk 的 `.env` 中配置实际地址并重启。以下端口对应本机示例。

```dotenv
MINIMAX_GATEWAY_URL=http://127.0.0.1:3308
MINIMAX_STUDIO_URL=http://127.0.0.1:3310
```

- `MINIMAX_GATEWAY_URL` 是服务端能访问的曜境网关地址。它需要支持项目画布、导演派单、生成任务和资产接口。直接填写 ComfyUI 的地址或通用模型 API 地址不能提供这套接口。
- `MINIMAX_STUDIO_URL` 是浏览器可以打开的画布前端地址。聊天和通话详情通过 `/#/canvas/<id>` 返回对应项目。手机访问时，回环地址指向手机自身，需要另行配置受保护、手机能访问的前端。不要把网关直接暴露到公网。
- 未配置网关时，新安装的 CrewDesk 不向模型提供工作台工具。旧配置中如果保存了 `settings.minimaxGatewayUrl`，也视为已配置。停用时同时移除两处网关设置。
- 接上工作台后可以先询问「现在有哪些可用的生图模型」。确认可用再提交小任务。收到制作卡表示已经进入跟踪流程。只有收到成品后才能确认交付。若回执不确定，先去画布核对，以免重复提交。

## 预告说明

预告里的「天台电影夜」是虚构项目。白模来自曜境的 3D 预演，海报与五秒动画由程序绘制。示例通过模拟的模型和网关接口送进真实的 CrewDesk 制作卡，未使用图像或视频生成模型。这段预告只展示操作流程。请查阅 [StageDesk 模型接入指南](https://github.com/chantellemah273-blip/StageDesk/blob/main/docs/MODEL-RECIPES.zh.md)，并逐项核对权重许可。

[桥接实现](../server/minimax-bridge.ts) · [联动回归测试](../server/minimax-bridge.test.ts) · [成品卡片](../client/src/components/RenderCard.tsx)

[英文联动预告 · 15 秒 MP4](media/yaojing-preview.mp4)
