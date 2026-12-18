# 在私聊里打电话

[返回首页](../README.zh.md) · [模型配置](CONFIGURATION.zh.md) · [远程访问](REMOTE-ACCESS.zh.md)

## 先打通第一通

1. 配好可用的对话模型。语音还需要可用的 DeepSeek 语音服务密钥。默认文字模型已经使用 `DEEPSEEK_API_KEY` 时，可先沿用这个密钥。
2. 在电脑上打开 `http://127.0.0.1:3320`，或从手机打开自己部署的 HTTPS 入口。进入一个没有静音的 Bot 私聊，点输入框旁的麦克风，允许录音。
3. 先说「你好」。确认听到回复后再试「现在做到哪儿了」。有正在进行的任务时，Bot 可以参考任务状态和派活回执。
4. 再点麦克风挂断。在聊天中点开通话记录，核对转写、动作回执和成品引用。可以从回执进入派活详情，再逐层返回。

群聊没有通话按钮。同一个私聊一次只允许一通电话。通话时尽量让页面保持在前台。浏览器可能在锁屏或切换应用时暂停采音。服务端设置了两小时上限和约 25 秒的短断线保留窗口，这些数值不代表每种设备都能连续通话两小时。

## 选择识别方式

语音通话通过 WebSocket 在浏览器与 CrewDesk 之间传送音频。浏览器需要麦克风权限和可用的 AudioWorklet。可在聊天顶部点头像，选择下一通使用的音色。

| 配置 | 如何处理声音 |
| --- | --- |
| 只填 `DEEPSEEK_API_KEY` | 使用 DeepSeek 分段识别和语音合成。 |
| `DEEPSEEK_VOICE_API_KEY` | 专用语音密钥，优先于通用 DeepSeek 密钥。语音合成需要 DeepSeek，即使文字模型在本地。 |
| `DASHSCOPE_API_KEY` | 未指定识别方式时，优先用阿里云百炼北京区 Fun-ASR 实时识别。 |
| `VOICE_ASR=sensevoice` | 优先用本机 SenseVoice 识别。需要下方的模型文件和可选原生依赖。 |
| `VOICE_ASR=deepseek` | 指定 DeepSeek 分段识别。 |

**本地识别仍可能发送音频。** SenseVoice 检测到派活、建群、创建 Bot、安排提醒等动作时，会把同一段音频交给 DeepSeek 复核。两次识别不一致时可能要求重说。本地模型缺失或失败时可回退到云端。转写还会发送给配置的对话模型，回复文本会发送给语音合成服务。请先确认这些数据可以交给对应提供商。

[DeepSeek 语音识别](https://api-docs.deepseek.com/zh-cn/guides/asr/) · [DeepSeek 语音合成](https://api-docs.deepseek.com/zh-cn/guides/tts/) · [百炼 Fun-ASR](https://help.aliyun.com/zh/model-studio/fun-asr-client-events)

### 可选的 SenseVoice

安装依赖时保留可选包 `sherpa-onnx-node`。从 [sherpa-onnx 发布页](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models) 选择兼容的 SenseVoice int8 模型，按该模型的许可和说明使用。仓库不附带模型权重。

```text
state/voice-asr/
  model.int8.onnx
  tokens.txt
```

可通过 `VOICE_SENSEVOICE_DIR` 指定其他目录。`VOICE_ASR_LANGUAGE` 默认 `zh`。更换识别方式后重启服务。

## 排查和隐私

- **按钮不可用**时先确认当前为私聊，Bot 未静音，网页是本机回环地址或 HTTPS，浏览器已授权麦克风。
- **文字正常但电话连不上**时检查反向代理是否转发 `/api/voice/socket` 的 WebSocket 升级，以及语音密钥是否配置。服务商可对识别、合成和对话分别计费。
- **有口头答复但找不到结果**时，点开通话详情，看动作回执或定时任务列表。缺少回执时先核对状态，避免重复提交。
- 转写和回执保存在 `data/voice/`。清理关联会话时会一并处理。Bot 的独立长期记忆和项目日志仍按各自规则保留。
