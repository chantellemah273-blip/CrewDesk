# Configure CrewDesk

[简体中文](CONFIGURATION.zh.md)

[Back to Home](../README.md) · [Permissions and Data Flow](../SECURITY.md) · [Voice](VOICE-CALL.md) · [Yaojing](STUDIO.md)

## First Launch

Run from the repository root. Node.js 24 is recommended, with 22.12 as the minimum. Use `node --version` and `npm --version` to check your environment. Install dependencies with `npm ci`, then run `npm run build` and `npm start`. On Windows, you can also double-click `Start-CrewDesk.cmd`.

You can open the UI, view presets, and create Bots even without a model key. Actual conversations require a working model service. On first launch, CrewDesk creates a primary Bot named "Assistant" by default and initializes its configuration from [team.example.json](../team.example.json). An existing `data/team.json` takes precedence over the template. If an older installation has only a root-level `team.json`, the service continues to use it.

### Using DeepSeek

At the repository root, copy [.env.example](../.env.example) to `.env` and edit `DEEPSEEK_API_KEY` locally. Get your key from the [DeepSeek Open Platform](https://platform.deepseek.com/). The built-in `deepseek` configuration uses `https://api.deepseek.com` and `deepseek-flash`. See the [API integration guide](https://api-docs.deepseek.com/zh-cn/) and [pricing documentation](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/).

At runtime, environment variables already present in the process take precedence. An `apiKey` saved for a provider in the team configuration takes precedence over that provider's environment variable. Restart the service after modifying `.env`.

### Using Other Chat Completions-Compatible APIs

Start the service once to generate the configuration file, then stop it. Open `data/team.json` in a local editor, keep the existing content, and make the following two changes. Save the file as UTF-8 and restart after making the changes. **Do not put configurations containing real keys into templates, chats, Issues, or commits.**

1. Add a separate `local` entry to the `providers` object. Only this section is shown below. Replace `your-model-id` with the actual model name that is installed or enabled. Enter the base path as the URL; CrewDesk appends `/chat/completions`.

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

2. Find the Bot with `"isPrimary": true` in the `agents` array, keep the other fields, and replace only the following two fields.

```json
{
  "provider": "local",
  "model": "your-model-id"
}
```

If the service requires a key, fill in `apiKey` in that provider object. It will remain in plain text in the local team file. External endpoints should use HTTPS, and the URL must not contain credentials, keys, query parameters, or fragments. Do not reuse the built-in `deepseek` identifier for a regular compatible service.

Newly created Bots inherit the provider and model currently used by the primary Bot. Existing colleagues keep their own configurations. It is recommended to test plain text first, then try assigning work. The model must support tool calling to assign work or use local tools. Web access, thinking, image understanding, and voice protocols vary by provider. Configuring only a local text model cannot enable full [voice calls](VOICE-CALL.md).

## Directories and Settings

| Item | Purpose |
| --- | --- |
| `workspace/` | Default working directory for a new office; suitable for putting test materials in first. This path does not restrict command-line permissions. |
| `data/team.json` | Team, models, working directories, shared skills, and approval rules. |
| `data/conversations/`, `data/uploads/` | Conversations and uploads. Deleting or cleaning up conversations reclaims attachments that are no longer referenced. |
| `data/bots/<id>/` | Each Bot's long-term memory, project records, and logs. The primary Bot can access other members' records through the memory tool. |
| `data/voice/`, `data/routines.json` | Call transcripts and receipts, schedules, and execution records. Bots can manage scheduled tasks directly in conversation without editing files. |
| `state/` | Optional voice models, remote access configuration, and runtime state. |

`PORT` defaults to `3320`. The local launcher always uses `127.0.0.1` and does not start a remote service by default. `CREWDESK_TOKEN` can add an access token to the local page. After you set it, enter it on the page; restarting the program invalidates local login sessions. For remote access, read the [deployment guide](REMOTE-ACCESS.md) first.

For isolated testing, point `CREWDESK_DATA` to a new absolute directory and `CREWDESK_TEAM` to a separate `team.json` inside it. Creating a new test office creates a working directory beside that data directory with the same name plus `-workspace`. Do not point two running instances at the same data.

## FAQ

**The browser opens, but messages won't send.** Check whether the key is saved in `.env` at the project root and whether the system appended `.txt` to the filename. Restart after saving. If you get HTTP 401, verify the key and endpoint. For 429, check the provider's quota and rate limits.

**Port 3320 is in use.** Each application instance only needs to be started once. Close the previous service or use a free port. The remote launcher always uses 3320 and cannot directly follow a custom port.

**PowerShell blocks npm from running.** On Windows, you can run `npm.cmd ci`, `npm.cmd run build`, and `npm.cmd start`. You can also use the .cmd launcher in the repository root.

**The desktop window did not open.** Try launching in the browser first. The first Electron launch needs to fetch the matching runtime. You can run `npm exec -- install-electron` in the root directory to check the download separately. See the [Electron installation guide](https://www.electronjs.org/docs/latest/tutorial/installation).

**No image-generation entry.** The default installation only enables currently available tools. Image and video production require [separate integration with Yaojing](STUDIO.md). Everyday chat does not require it.
