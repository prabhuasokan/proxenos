# Tapback

Control your Claude Code sessions from iMessage, using [Photon Spectrum](https://photon.codes/spectrum).

Text **afk** to the bridge. From then on, Claude Code texts you whenever it needs permission or finishes a task:

| You send | Permission prompt | "Done" message |
|---|---|---|
| 👍 / ‼️ | allow | let it finish |
| ❤️ | allow, and always allow this for the rest of the session | — |
| 👎 / 😂 | deny | — |
| ❓ | text back the full request | — |
| a text reply | deny, and tell Claude what to do instead | Claude keeps working on your reply |

Other texts: `afk`, `back`, `status`. Each project gets its own colored dot (🟣 noema, 🔵 openhouse-3d…), so you can tell parallel sessions apart. While you're at the desk (`back`), the hooks do nothing and prompts stay in the terminal. If the bridge isn't running, Claude Code behaves as usual.

## Setup

1. `cp .env.example .env`, then fill in your Photon project ID and secret and your own number.
2. `npm install && npm start`
3. Add the hooks to `~/.claude/settings.json`, replacing the path:

```json
{
  "hooks": {
    "PermissionRequest": [{ "matcher": "*", "hooks": [{ "type": "command", "command": "node /path/to/tapback/src/hook.ts", "timeout": 600 }] }],
    "Stop": [{ "hooks": [{ "type": "command", "command": "node /path/to/tapback/src/hook.ts", "timeout": 600 }] }]
  }
}
```

To try it without Photon: run `npm run fake`, then tap back with `curl 127.0.0.1:7879 -d '{"emoji":"👍","to":"<id>"}'`.
