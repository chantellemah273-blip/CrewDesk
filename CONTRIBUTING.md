# Contributing to CrewDesk

[简体中文](CONTRIBUTING.zh.md)

A good place to start is a reproducible experience issue. You can submit Issues and PRs in Chinese or English. Use fictional data and avoid disclosing chat content, private working directories, model keys, or device addresses.

## Run locally

Windows and Node.js 24 are recommended; the minimum is Node.js 22.12. Create a branch from `main` in your own fork. Working only on the UI and automated tests does not require real keys, model weights, a workbench, or a public gateway.

```sh
git clone https://github.com/chantellemah273-blip/CrewDesk.git
cd CrewDesk
npm ci
npm run dev
```

In development mode, the Vite page is served at `http://localhost:5180` by default and proxies to `127.0.0.1:3320`. If an access token is set, first visit `/api/login` on the same origin as the development page. Avoid running a production service on the same port at the same time. Do not connect tests to the office you are personally using.

## Where to start reading

| What you want to change | Entry points |
| --- | --- |
| Chat, interjections, task queuing, and handoff | [Orchestrator](server/orchestrator.ts) · [Prompts and context](server/prompt.ts) · [Collaboration regression](server/orchestrator.test.ts) |
| Tools, models, and approvals | [Model calls](server/providers/openai.ts) · [Tool definitions and execution](server/providers/localtools.ts) · [Approvals](server/approvals.ts) |
| Creation and appearance | [Role presets](server/presets/role-catalog.ts) · [Creation window](client/src/components/NewChat.tsx) · [Jelly avatar](client/src/components/Avatar.tsx) |
| Sessions, long-term memory, and scheduled tasks | [Sessions](server/store.ts) · [Memory](server/bot-memory.ts) · [Scheduling](server/routines.ts) |
| Voice and real-time updates | [Call service](server/voice.ts) · [Voice client](client/src/useVoiceCall.ts) · [Events](server/events.ts) · [State](client/src/state.ts) |
| Optional creative workbench | [Gateway bridge](server/minimax-bridge.ts) · [Isolated tests](server/minimax-bridge.test.ts) |
| Access and remote deployment | [Local access](server/access.ts) · [Remote gateway](scripts/remote-crewdesk-proxy.mjs) · [Startup regression](server/release.test.ts) |

## Before submitting

- Keep strict TypeScript. When changing tools, also check the tools the model actually receives, runtime validation, and prompts. Respect user-defined roles, memory, and skills.
- For bug fixes, write behavioral tests that reproduce the old issue. For network, task assignment, voice, and GPU tasks, use isolated data and mock services to avoid real costs. Tests must not rely on `.env`, `data/`, or `state/` already present on the development machine.
- Run `npm run verify`. It runs `npm run typecheck`, `npm test`, and `npm run build` in that order. Run `npm audit` if needed. For Windows-specific behavior, state whether it has been tested on Windows.
- Check `git diff --cached` to confirm there are no secrets, real conversations, uploaded files, model weights, logs, or personal paths. Attach redacted screenshots for UI changes, and note when recordings depict simulated scenarios.
- Describe the differences users can observe, how you verified them, devices that still need testing, and potential compatibility impact.

[Configuration guide](docs/CONFIGURATION.md) · [Security reporting](SECURITY.md#reporting) · [Code of Conduct](CODE_OF_CONDUCT.md)
