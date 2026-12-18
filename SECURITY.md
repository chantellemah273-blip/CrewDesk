# CrewDesk Security Notes

[简体中文](SECURITY.zh.md)

## Scope

CrewDesk is an app for one trusted user to operate their own computer. **Regular Bots can read and write files, run commands, access the network, and handle the clipboard automatically by default.** Adding members to a group or changing avatars or groups does not establish OS-level permission isolation. The Bot's working directory determines the default location but cannot restrict system commands from accessing other paths. People granted access to the remote office can also use these capabilities.

- For initial trials, use a separate standard system account, a clean working directory, and low-quota API credentials. Do not run as administrator, and do not expose the entry point to other users on shared computers.
- Text from web pages, attachments, prompts, Skills, and external tool responses may contain instructions that mislead the model. Verify the source first, and keep your own version history for important files. Check the proposed action and its target before allowing irreversible changes.
- When you need to add approvals, stop the service and merge the rule below into `settings.autoReview` in the local `data/team.json`. Explicit `require` rules take precedence over auto-approval. `*` requires most function tools to request approval first, except built-in paths such as member lookup. This rule does not cover regular model requests, native internet access, all automatic scheduling paths, or external tasks already running.

```json
{
  "autoReview": [
    { "id": "review-tools", "tool": "*", "action": "require" }
  ]
}
```

## Where Data Goes

| Entry point | Data and boundaries |
| --- | --- |
| Text and collaboration | Prompts, related messages, memory, attachment contents, quotes, tool results, and reports from other Bots may be sent to the configured model. Interjections, summaries, routing, and scheduled tasks may also generate calls. |
| Local storage | The working directory, `.env`, `data/`, `state/`, and legacy `team.json` should all be treated as private. Team files may contain plaintext API keys. Clearing chats still retains separate memory and logs. Browsers may save drafts. |
| Voice | Audio is sent to the selected recognition service. Even with local SenseVoice, action review or failure fallback may invoke cloud recognition. Speech synthesis uses DeepSeek. [Details](docs/VOICE-CALL.md) |
| External workbench | Task requirements, reference materials, and project identifiers are sent to the gateway you configure. Canvases, deliverable files, and third-party retention are not automatically deleted when chats are cleared. |
| Remote access | Listens on loopback only by default. If you need remote access, use the [separate HTTPS gateway](docs/REMOTE-ACCESS.md), and safeguard sessions and devices. |

File previews and built-in file tools protect some sensitive directories and filenames. Ordinary tool processes started by the app filter out CrewDesk's service keys. **These measures cannot prevent system commands from reading the disk with the current user's permissions.** Do not bring untrusted code or models into a work environment with real secrets.

## Reporting

If you see **Report a vulnerability** on the GitHub [Security page](https://github.com/chantellemah273-blip/CrewDesk/security), submit privately through that entry point. If it is not yet available, please leave only "requesting private contact with the maintainers" and the contact information you are willing to make public in [Issues](https://github.com/chantellemah273-blip/CrewDesk/issues), and wait until a private channel is established before describing the details.

Please provide the affected version or commit, system environment, scope of impact, a minimized fictional example, and suggested fix. Do not submit keys, cookies, real sessions, full logs, audio, unredacted screenshots, or directly exploitable details. If credentials may have been exposed, immediately revoke or rotate them in the corresponding service.
