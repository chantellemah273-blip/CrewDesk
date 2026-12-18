# Changelog

## v0.1.0 · 2026-12-18

- Ask for progress in a busy private chat, queue another assignment and expand a handoff to read the brief and reply. Classification and response time depend on the model.
- Choose among 14 interactive SVG jelly avatars, including the white whale and purple Imp, with pointer and caret tracking, poke reactions and eight moods.
- Share recipes through the team API. Ordinary bots fetch full instructions with `LoadSkill` on demand. The optional `npm run skills:examples` installer preserves existing names and IDs.
- Use voice calls, scheduled work and optional remote access. Connect the separately deployed [StageDesk](https://github.com/chantellemah273-blip/StageDesk) for [media tasks, cards and canvas links](docs/STUDIO.md).

Single trusted operator only. Ordinary bots can run local commands, write files and use the network without confirmation by default. Use low privileges and loopback. Provider fees and data transfer may apply. Scripted chat and mock studio previews do not establish live model accuracy, device compatibility or GPU generation.

### 中文摘要

首版支持私聊中途插话、追加排队、展开交接、14 种互动果冻头像、共享 Skill 按需加载与防覆盖示例安装器。语音、定时任务、远程访问和 [StageDesk 联动](docs/STUDIO.zh.md) 按需配置。普通 Bot 默认可直接执行命令、写文件和联网，仅限单人低权限隔离使用。服务商可能收费并接收数据。演示采用脚本回复、模拟网关和预制素材，未验证真实模型分类准确率、真机兼容性或 GPU 出片闭环。
