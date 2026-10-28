# Proxenos build plan

Proxenos is a coordinator in iMessage that hands work between the AI assistants you already use.
Each milestone ends in one commit and something you can try from your phone.

## Architecture
```
iPhone ⇄ Photon v2 (iMessage) ⇄ Proxenos server
                                  ├─ Coordinator: plans steps, tracks the task record
                                  ├─ Workers: @claude (Claude Code), @chatgpt (OpenAI images), @grok (xAI)
                                  └─ Workspace: workspaces/<task>/ with brief, assets, site, task.json
```

## Milestones
| # | Milestone | Done when | Needs from you |
|---|---|---|---|
| M0 ✅ | Scaffold: TypeScript, Photon v2 transport (from Tapback), fake phone for tests | `npm test` passes on the fake phone | nothing |
| M1 ✅ | Echo loop | You text "ping", Proxenos texts "pong" | Photon project ID + API key (already have them) |
| M2 ✅ | Coordinator | A brief with @mentions comes back as a numbered plan | nothing (uses your Claude login) |
| M3 ✅ | Task record + workspace | Every step's status lives in `task.json`, and Proxenos texts progress | nothing |
| M4 ✅ | @claude worker | Claude Code builds a site in the task workspace | nothing |
| M5 ✅ | Preview link | A preview URL arrives in iMessage | Vercel token (optional; otherwise a temporary tunnel) |
| M6 ✅ | @chatgpt worker + handoff | Generated image arrives in the thread and is used by @claude | OpenAI API key |
| M7 ✅ | Revisions | Replying "bigger headline" produces preview v2 | nothing |
| M8 ✅ | @grok X search + post | "ship it" deploys, and @grok's draft comes back with a one-tap X link | xAI API key |
| M9 | Demo hardening | Rehearsed end to end, timeouts, backup recording | nothing |

**For tonight:** M0–M6 is the core demo, with M7–M8 if time allows. The animated concept covers anything unfinished.

## Status
- **M0–M1 done:** "ping" → "pong 🏓" verified from the owner's iPhone over Photon v2.
- **M2 done:** a brief with @mentions comes back as a numbered plan (Claude Haiku via `claude -p`, ~12 s), with a review step before publishing.
- **M3–M4 done:** each brief gets a task folder with `task.json`; @claude (Claude Code, Sonnet, file tools only) built the site in ~50 s, and Proxenos paused for the owner's OK. Unconnected workers are skipped, not faked.
- **M5 done:** after building, @claude deploys a public Vercel preview (`<task>-preview.vercel.app`, sent as its own message for a link card); after the owner's OK the publish step deploys `<task>.vercel.app`. Verified end to end from the iPhone.
- **M6 done:** @chatgpt makes the hero image with `gpt-image-2` (~15 s), Proxenos sends it into the thread via a Photon attachment, and @claude builds with it. Images are copied into `site/assets` so they deploy.
- **M7 done:** during review, any reply other than "ok" revises the site in place (~25 s) and sends v2; image changes re-run @chatgpt first. A failed change keeps the last good version.
- **M8 done:** @grok searches X with xAI's `x_search` (handle filters, image understanding; found @PhotonHQ's pitch-night post in ~23 s), hands findings to @chatgpt, and drafts the launch post with a one-tap X intent link. Verified end to end from the iPhone with all four assistants.
- **Quick replies:** Photon's shared line can't send or receive tapbacks (tested both ways), so one-emoji replies stand in: 👍 ❤️ ✅ 🚀 approve, 🔁 another take, 👎 stop, ❓ status. A typing bubble shows while workers run, and changes apply to whichever step is under review. Voice notes work too (Apple's transcript, or OpenAI transcription when there's none), but misheard names make them unreliable for briefs.

## Rules
- The coordinator assigns each step explicitly. Workers never talk to each other.
- Nothing is published without your approval in the thread.
- Only your own number can drive Proxenos.
- Secrets live in `.env`, which is never committed.

## Open questions
- **Photon:** deliver tapbacks to agents (inbound) and allow sending them on shared lines.
- **Muse:** what product is it, and what does it expose (API, app, share links)?
- **ChatGPT context:** reading share links needs a test (M6+).
