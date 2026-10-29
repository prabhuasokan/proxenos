// Proxenos's brain: reads texts and voice notes from the owner and answers in the same thread.
// A brief becomes a plan, the plan becomes a task, and the runner works through it.
// Photon's shared line doesn't pass tapbacks on, so one-emoji replies stand in for them.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Discussion, isDiscussion, type Speaker, type SpeakerName } from "./discussion.ts";
import { formatPlan, isBrief, type Planner } from "./plan.ts";
import type { Inbound, Phone } from "./phone/phone.ts";
import type { TaskRunner } from "./runner.ts";
import { createTask, formatStatus } from "./task.ts";
import type { Worker } from "./workers/worker.ts";

export type ProxenosDeps = {
  phone: Phone;
  planner: Planner;
  runner: TaskRunner;
  workspaceRoot: string;
  /** ChatGPT and Claude voices for discussions, plus @grok to research the topic first. */
  discuss?: { speakers: Record<SpeakerName, Speaker>; researcher?: Worker };
};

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
  // iPhones send 👍🏻 with a skin-tone modifier and often a variation selector; ignore both.
  const t = text
    .trim()
    .toLowerCase()
    .replace(/[\u{1F3FB}-\u{1F3FF}\uFE0F]/gu, "")
    .replace(/[.!,]+$/g, "")
    .replace(/\s+/g, " ");
  return COMMANDS.find(([, re]) => re.test(t) || re.test(`${t}\uFE0F`))?.[0];
}

/** True for a reply that's only emoji or punctuation, with no words to act on. */
export function isOnlySymbols(text: string) {
  return !/[\p{L}\p{N}]/u.test(text);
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

export function attachProxenos({ phone, planner, runner, workspaceRoot, discuss }: ProxenosDeps) {
  let discussion: Discussion | undefined;
  let discussionDone: Promise<void> = Promise.resolve();

  /** Researches with @grok when tagged, then lets ChatGPT and Claude talk it over. */
  async function startDiscussion(topic: string) {
    const plan = {
      title: `Discussion: ${topic.replace(/@\w+/g, "").replace(/\s+/g, " ").trim().slice(0, 48)}`,
      steps: [{ id: 1, worker: "grok" as const, action: "research the topic on X", output: "findings", uses: [] }],
    };
    // Registered before any await, so a 👎 or a note sent right away finds it.
    const current = (discussion = new Discussion({ phone, speakers: discuss!.speakers, topic }));
    const task = await createTask(workspaceRoot, topic, plan);
    if (current !== discussion) return; // stopped already
    await phone.send("🗣 @chatgpt and @claude will talk this over: up to 4 rounds, ChatGPT building and Claude deepening, working toward a shared answer.\nText anything to add to the discussion, or 👎 to stop.");

    let evidence: string | undefined;
    let sources: string[] = [];
    if (/(^|[^\w.])@grok\b/i.test(topic) && discuss!.researcher) {
      await phone.send("⏳ @grok: researching on X first…");
      await phone.typing(true);
      const found = await discuss!.researcher.run({ task, step: { ...task.steps[0], status: "running" }, inputs: [] }).finally(() => void phone.typing(false));
      if (found.status === "done") {
        evidence = found.summary;
        sources = found.sources ?? (found.link ? [found.link] : []);
        await phone.send(found.summary);
        if (found.link) await phone.send(found.link);
      } else {
        await phone.send(`⏭ @grok couldn't research it (${found.summary}), so they'll go without.`);
      }
    }
    if (current !== discussion) return; // stopped during research

    const result = await current.run(evidence, sources);
    const transcript = result.turns.map((t) => `**${t.speaker === "chatgpt" ? "ChatGPT" : "Claude"}:** ${t.text}${t.agrees ? " _(agrees)_" : ""}`).join("\n\n");
    await writeFile(join(task.dir, "discussion.md"), `# ${topic}\n\n${evidence ? `## @grok's findings\n\n${evidence}\n\n` : ""}## Discussion\n\n${transcript}\n\n## Outcome\n\n${result.outcome || "(stopped)"}\n`);
  }

  phone.onMessage(async (msg: Inbound) => {
    const text = (msg.voice ? normalizeVoice(msg.text) : msg.text).trim();
    const command = commandOf(text);

    if (command === "ping") return void (await phone.send("pong 🏓"));

    if (discussion) {
      if (command === "stop") {
        discussion.stop();
        discussion = undefined;
        return void (await phone.send("🛑 Stopped the discussion. What they said so far is in the task folder."));
      }
      if (command === "status") return void (await phone.send(`🗣 ChatGPT and Claude are discussing: “${discussion.topic}”`));
      discussion.note(text);
      return void (await phone.send("📝 Passing that to both of them."));
    }

    if (discuss && isDiscussion(text)) {
      if (runner.active) {
        return void (await phone.send(`Still working on “${runner.active.title}”. Finish it (👍) or stop it (👎) first.`));
      }
      discussionDone = startDiscussion(text)
        .catch(async (err) => {
          console.error("[proxenos] discussion failed:", err);
          await phone.send("⚠️ The discussion broke off. Try again in a moment.");
        })
        .finally(() => (discussion = undefined));
      return;
    }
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
      if (!command && isOnlySymbols(text)) {
        return void (await phone.send("I didn't catch that. 👍 continue · 🔁 another take · 👎 stop, or describe the change."));
      }
      // Tagging a different assistant is a new request, not a change to what you're reviewing.
      const tagged = [...text.matchAll(/(?:^|[^\w.])@(chatgpt|claude|grok)\b/gi)].map((m) => m[1].toLowerCase());
      const reviewing = runner.reviewing;
      if (tagged.length && !tagged.every((t) => t === reviewing?.worker)) {
        return void (await phone.send(
          `That looks like a new request. You're still reviewing “${runner.active!.title}”: send 👍 to finish it or 👎 to stop it, then send the new one.`,
        ));
      }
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
      console.error("[proxenos] planning failed:", err);
      await phone.send("I couldn't plan that one. Try rephrasing the brief?");
    }
  });

  return {
    /** Resolves when the current discussion finishes; tests await it. */
    discussionSettled: () => discussionDone,
  };
}
