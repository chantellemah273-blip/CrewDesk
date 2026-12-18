# Calling in private chats

[简体中文](VOICE-CALL.zh.md)

[Back to home](../README.md) · [Model configuration](CONFIGURATION.md) · [Remote access](REMOTE-ACCESS.md)

The voice workflow is tuned for Mandarin. English speech accuracy has not been verified.

## Get your first call working

1. Configure a working chat model. Voice also requires a working DeepSeek voice service key. If the default text model already uses `DEEPSEEK_API_KEY`, you can reuse this key for now.
2. On your computer, open `http://127.0.0.1:3320`, or open your deployed HTTPS entry point from your phone. Open a private chat with a Bot that is not muted, click the microphone next to the input box, and allow recording.
3. Start by saying "Hello" (你好). After you hear a reply, try "Where are things now?" (现在做到哪儿了). When a task is in progress, the Bot can refer to the task status and assignment receipts.
4. Click the microphone again to hang up. In the chat, open the call record and check the transcript, action receipts, and artifact references. From a receipt, you can open the assignment details and navigate back level by level.

Group chats have no call button. Only one call is allowed at a time per private chat. During a call, try to keep the page in the foreground. Browsers may pause audio capture when the screen is locked or you switch apps. The server has a two-hour cap and a roughly 25-second grace window for brief disconnects; these values do not mean every device can sustain a two-hour call.

## Choose a recognition method

Voice calls transmit audio between the browser and CrewDesk over WebSocket. The browser needs microphone permission and a working AudioWorklet. Click the avatar at the top of the chat to choose the voice for the next call.

| Configuration | How audio is handled |
| --- | --- |
| Only `DEEPSEEK_API_KEY` is set | Uses DeepSeek segmented recognition and speech synthesis. |
| `DEEPSEEK_VOICE_API_KEY` | Dedicated voice key, takes precedence over the general DeepSeek key. Speech synthesis requires DeepSeek even if the text model is local. |
| `DASHSCOPE_API_KEY` | When no recognition method is specified, prefers Alibaba Cloud Model Studio (Bailian) Beijing region Fun-ASR real-time recognition. |
| `VOICE_ASR=sensevoice` | Prefers local SenseVoice recognition. Requires the model files below and the optional native dependencies. |
| `VOICE_ASR=deepseek` | Specifies DeepSeek segmented recognition. |

**Local recognition may still send audio.** When SenseVoice detects actions such as assigning work, creating a group, creating a Bot, or scheduling a reminder, it sends the same audio segment to DeepSeek for review. If the two recognitions disagree, you may be asked to repeat yourself. If the local model is missing or fails, it may fall back to the cloud. Transcripts are also sent to the configured chat model, and reply text is sent to the speech synthesis service. Please first confirm that this data can be shared with the corresponding providers.

[DeepSeek speech recognition](https://api-docs.deepseek.com/zh-cn/guides/asr/) · [DeepSeek speech synthesis](https://api-docs.deepseek.com/zh-cn/guides/tts/) · [Bailian Fun-ASR](https://help.aliyun.com/zh/model-studio/fun-asr-client-events)

### Optional SenseVoice

Keep the optional package `sherpa-onnx-node` when installing dependencies. Choose a compatible SenseVoice int8 model from the [sherpa-onnx releases page](https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models), and use it according to the model's license and instructions. The repository does not include model weights.

```text
state/voice-asr/
  model.int8.onnx
  tokens.txt
```

You can specify another directory with `VOICE_SENSEVOICE_DIR`. `VOICE_ASR_LANGUAGE` defaults to `zh`. Restart the service after changing the recognition method.

## Troubleshooting and privacy

- If **the button is unavailable**, first confirm that you are in a private chat, the Bot is not muted, the page is on a local loopback address or HTTPS, and the browser has granted microphone permission.
- If **text works but calls won't connect**, check whether the reverse proxy forwards WebSocket upgrades for `/api/voice/socket`, and whether the voice key is configured. Providers may bill recognition, synthesis, and chat separately.
- If **you got a spoken reply but can't find the result**, open the call details and check the action receipts or the scheduled task list. If a receipt is missing, check the status first to avoid resubmitting.
- Transcripts and receipts are stored in `data/voice/`. They are handled together when the associated conversation is cleaned up. A Bot's separate long-term memory and project logs are still retained according to their own rules.
