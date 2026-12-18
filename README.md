# CrewDesk · A personal AI office

[简体中文](README.zh.md) · [15s studio teaser](docs/media/yaojing-preview.mp4) · [Setup](#setup) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md)

Built on [OpenGrokBot](https://github.com/Z4YT0N/OpenGrokBot), CrewDesk lets you keep talking while multiple bots work. Connect the [StageDesk infinite canvas](https://github.com/chantellemah273-blip/StageDesk) to hand a script to an AI director. Independent project, unaffiliated with xAI.

![CrewDesk jelly avatars. Keep talking while your bots work.](docs/media/banner-en.png)

Ask your assistant to hand a poster headline to a copywriter. While the copywriter works, ask how it's going. Then ask for a group invitation, too. **The same chat stays open, the first job keeps running, and the follow-up can queue behind it.** Click the handoff to see what the two bots said.

![A handoff, a progress check and two deliveries in a single chat](docs/media/work.gif)

The recording uses the actual UI, orchestrator and queue with scripted model replies and fictional data. It has been edited for pacing. The UI starts in English. Click **中** in the expanded sidebar for Simplified Chinese or **EN** to switch back. This reloads the page, so finish calls first. Your choice stays in this browser. New offices ask bots to follow your message language. Some server messages, role prompts and voice features still use Chinese.

[Watch the one-minute tour](docs/media/crewdesk.mp4) · [English captions](docs/media/crewdesk.srt)

## Meet the jelly crew

Pick from [14 SVG shapes](docs/media/jelly.png) when creating a bot. Give each regular teammate a shape and color, from a white whale to a cloud, clover, butterfly or droplet. The Imp with curved horns and a tail has its own purple palette. Layered highlights give them depth. Their eyes follow your pointer and typing caret. Poke one to see it react, or watch it switch between eight moods, including thinking and dancing. [Open the picker screenshot](docs/media/picker-en.png)

## CrewDesk × StageDesk

**“Turn that headline into a poster. Then make a five-second opener.”**

Connect a separate **Yaojing (曜境)** studio and your bots can create and edit images, make videos and send the finished files back to chat. Use the canvas to inspect references, track progress or block a camera move in 3D.

![15-second preview of a rooftop movie poster and video returning to CrewDesk chat through Yaojing](docs/media/studio-preview.gif)

[15-second teaser with music (MP4)](docs/media/yaojing-preview.mp4) · [How the integration works](docs/STUDIO.md) · [Bridge source](server/minimax-bridge.ts)

**[StageDesk (Yaojing)](https://github.com/chantellemah273-blip/StageDesk) is open source and deployed separately.** This repository includes CrewDesk and the bridge. The studio, ComfyUI and model weights are separate. The preview uses a mock gateway and pre-rendered artwork. No image or video generation model ran during recording.

## Setup

Use Node.js 22.12 or newer. Node 24 on Windows is recommended. Text chat works without a GPU or media studio. Model providers may charge for requests.

> [!IMPORTANT]
> This is a single-user application. Ordinary bots can run commands, write files and use the network **without prompting by default**. Start in a low-privilege account with a clean workspace. Keep the server on loopback. Messages, files, tool output and voice data may reach the services you configure.

```sh
git clone https://github.com/chantellemah273-blip/CrewDesk.git
cd CrewDesk
npm ci
npm run build
```

Copy [.env.example](.env.example) to `.env` if you don't have one, fill in `DEEPSEEK_API_KEY` locally, then run `npm start`. Visit [127.0.0.1:3320](http://127.0.0.1:3320). Windows users can launch `Start-CrewDesk.cmd` directly after configuring the key. For Electron, stop the browser server and run `npm run desktop` after building.

The first launch creates `data/team.json` from [the example](team.example.json). To use a compatible Chat Completions endpoint, stop the server, add a distinct provider and set the primary bot's provider and model as shown in the [configuration guide](docs/CONFIGURATION.md). New bots inherit the primary bot's model. Provider features differ.

## Try it

1. Click **+** and name a bot **Writer**. [See the jelly avatar picker](docs/media/picker-en.png).
2. Return to the white whale **Assistant**. Send `Ask Writer for a headline for Rooftop Movie Night.` While Writer is busy, ask `How is it going?` and add `Add a group invite for Friday at 7:30 pm.` Open **Sent to Writer** to inspect the handoff. A stop or redirect can interrupt work. External jobs may continue.
3. Use `Ctrl+Shift+G` or `⌘G` for group chat and `Ctrl+K` or `⌘K` to search. Ask for a recurring reminder in plain language. Check the schedule in the chat details and keep the server running.
4. [Voice calling](docs/VOICE-CALL.md) uses DeepSeek speech services even with local transcription. [Phone access](docs/REMOTE-ACCESS.md) requires a separately configured HTTPS gateway.

## Give the crew a shared skill

With the local server running, open another terminal at the repository root and run `npm run skills:examples`. For Chinese recipes use `npm run skills:examples -- --zh` instead. Both sets share IDs. Installation is optional and preserves existing IDs and display names.

| Send this to Assistant | What to check |
| --- | --- |
| `/shotlist Plan a 15-second vertical trailer for Rooftop Movie Night.` | Do the cuts add up to 360 frames at 24 fps? |
| `/subtitles Show “Lights down” on frames [23,48) and “Stars out” on [48,84).` | Does the first SRT cue start at 00:00:00,958? |
| `/sourcecheck Which claims does this test log support?` | Does each claim point to a specific record? |

Beyond `/shotlist`, `/subtitles` and `/sourcecheck`, add your own workflow via the office API (`PUT /api/team/skills/:id` with `name`, `description` and `body`). Send `If-None-Match: *` to avoid overwriting a recipe. Ordinary bots see a short catalog and can call `LoadSkill` for the full recipe, by default up to two per turn. The isolated role with internal ID `writer` is excluded. [Read the recipes](examples/skills.json) or trace a chat through the [orchestrator](server/orchestrator.ts), [queue tests](server/orchestrator.test.ts) and [installation tests](server/release.test.ts).

## Credits

Based on [OpenGrokBot](https://github.com/Z4YT0N/OpenGrokBot) by Mahmoud Amr (FortuneCode). [MIT license](LICENSE). The bundled ZCOOL XiaoWei font subset is covered by [SIL OFL 1.1](client/src/fonts/OFL-ZCOOL-XiaoWei.txt). CrewDesk is an independent project.
