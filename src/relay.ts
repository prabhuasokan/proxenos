// Relay's brain: reads texts and voice notes from the owner and answers in the same thread.
// A brief becomes a plan, the plan becomes a task, and the runner works through it.
// Photon's shared line doesn't pass tapbacks on, so one-emoji replies stand in for them.
import { formatPlan, isBrief, type Planner } from "./plan.ts";
import type { Inbound, Phone } from "./phone/phone.ts";
import type { TaskRunner } from "./runner.ts";
import { createTask, formatStatus } from "./task.ts";

export type RelayDeps = { phone: Phone; planner: Planner; runner: TaskRunner; workspaceRoot: string };

const HELP = [
  "Tag who should do what, e.g. “@grok find photonHQ's latest post. @chatgpt make a hero image from it. @claude build a one-page site.”",
  "Text or voice notes both work. While I wait on you: 👍 continue · 🔁 another take · 👎 stop · ❓ status",
].join("\n");

export type Command = "approve" | "redo" | "stop" | "status" | "ping";

const COMMANDS: [Command, RegExp][] = [
  ["approve", /^(ok|okay|yes|yep|yeah|y|go|go ahead|approve[d]?|looks good|lgtm|ship it|send it|do it|👍|❤️|❤|✅|👌|🚀|🔥|💯)$/],
  ["redo", /^(redo|retry|try again|another take|again|🔁|🔄|♻️)$/],
  ["stop", /^(stop|cancel|no|nope|abort|👎|❌|🛑)$/],
  ["status", /^(status|where are we|what's happening|❓|\?)$/],
  ["ping", /^ping$/],
];

/** Reads a reply as a command, forgiving case, trailing punctuation and voice-note capitalisation. */
export function commandOf(text: string): Command | undefined {
  const t = text.trim().toLowerCase().replace(/[.!,]+$/g, "").replace(/\s+/g, " ").replace(/️/g, "");
  return COMMANDS.find(([, re]) => re.test(t) || re.test(`${t}️`))?.[0];
}

// How speech-to-text tends to hear the assistant names after "at" ("Add crock" for "@grok").
const SPOKEN_TAGS: [string, RegExp][] = [
  ["@chatgpt", /(?:\b(?:at|add|hey|and)\s+|@\s?)(?:chat|chad|chatty)\s?-?\s?(?:gpt|g\.?\s?p\.?\s?t\.?|pt)\b/gi],
  ["@claude", /\b(?:at|add|hey)\s+(?:claude|claud|clawed|cloud|clod|clock|claw)\b/gi],
  ["@grok", /\b(?:at|add|hey|and)\s+(?:grok|grock|groc|grog|croc|crock|crok|brock|rock)\b/gi],
];

/** Voice transcripts spell tags out ("at Claude", "Add crock"); turn them back into @tags. */
export function normalizeVoice(text: string) {
  return SPOKEN_TAGS.reduce((t, [tag, re]) => t.replace(re, tag), text);
}

export function attachRelay({ phone, planner, runner, workspaceRoot }: RelayDeps) {
  phone.onMessage(async (msg: Inbound) => {
    const text = (msg.voice ? normalizeVoice(msg.text) : msg.text).trim();
    const command = commandOf(text);

    if (command === "ping") return void (await phone.send("pong 🏓"));
    if (command === "status") {
      return void (await phone.send(runner.active ? formatStatus(runner.active) : "Nothing running. Send a brief to start."));
    }
    if (command === "stop" && runner.active) {
      const task = runner.stop()!;
      return void (await phone.send(`🛑 Stopped “${task.title}”. Everything made so far is in the task folder.`));
    }

    if (runner.revising) {
      return void (await phone.send("Still applying your last change. I'll send the new version when it's ready."));
    }

    if (runner.waitingOnYou) {
      // No separate acknowledgements: Photon may deliver them after the next step's text.
      if (command === "approve") return void runner.approve();
      const request = command === "redo" ? "try a fresh, noticeably different take" : text;
      if (runner.revise(request)) return;
      return void (await phone.send("There's nothing to change yet. Reply 👍 to continue."));
    }

    // Voice notes are planned even without a clear @tag: the planner can work out misheard names.
    if (!isBrief(text) && !msg.voice) return void (await phone.send(HELP));

    if (runner.busy) {
      return void (await phone.send(`Still working on “${runner.active!.title}”. Send ❓ to see where it is, or 👎 to stop.`));
    }

    await phone.send(msg.voice ? `🎙 Heard: “${text}”\n🧭 Planning…` : "🧭 Planning…");
    try {
      const plan = await planner.plan(msg.voice ? `(voice note, transcribed; names may be misheard) ${text}` : text);
      await phone.send(formatPlan(plan));
      if (plan.question) return;
      runner.start(await createTask(workspaceRoot, text, plan));
    } catch (err) {
      console.error("[relay] planning failed:", err);
      await phone.send("I couldn't plan that one. Try rephrasing the brief?");
    }
  });
}
