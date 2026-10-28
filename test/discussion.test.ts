import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Discussion, formatOutcome, isDiscussion, parseOutcome, readTurn, turnPrompt, withLinks, type Speaker } from "../src/discussion.ts";
import { FakePhone } from "../src/phone/fake.ts";
import { attachProxenos } from "../src/proxenos.ts";
import { TaskRunner } from "../src/runner.ts";
import type { Worker } from "../src/workers/worker.ts";

/** A speaker that replays scripted turns and records the prompts it was given. */
function scripted(lines: string[], summary = '{"agreed": ["x"], "differ": [], "recommendation": ["y", "z"]}') {
  const prompts: string[] = [];
  const speaker: Speaker = {
    say: async (system, prompt) => {
      prompts.push(prompt);
      return system.includes("neutral, plain summaries") ? summary : (lines.shift() ?? "Nothing more.\nSTANCE: DISAGREE");
    },
  };
  return { speaker, prompts };
}

test("isDiscussion needs both tags and a reason to talk", () => {
  assert.equal(isDiscussion("@chatgpt @claude debate whether agents need tapbacks"), true);
  assert.equal(isDiscussion("@chatgpt and @claude, come to an agreement on pricing"), true);
  assert.equal(isDiscussion("@chatgpt make an image. @claude build a site"), false);
  assert.equal(isDiscussion("@claude debate this"), false);
});

test("readTurn splits off the stance line", () => {
  assert.deepEqual(readTurn("Tapbacks matter.\nSTANCE: AGREE"), { text: "Tapbacks matter.", agrees: true });
  assert.deepEqual(readTurn("Not convinced.\n\nSTANCE: disagree."), { text: "Not convinced.", agrees: false });
  assert.deepEqual(readTurn("No stance line"), { text: "No stance line", agrees: false });
});

test("it ends early once both agree in a row, then texts the outcome", async () => {
  const phone = new FakePhone();
  const gpt = scripted(["Yes, because approvals.\nSTANCE: DISAGREE", "Fair, your version is better.\nSTANCE: AGREE"]);
  const claude = scripted(["Only for approvals, not chat.\nSTANCE: DISAGREE", "Glad we landed there.\nSTANCE: AGREE"]);
  const result = await new Discussion({ phone, speakers: { chatgpt: gpt.speaker, claude: claude.speaker }, topic: "do agents need tapbacks?" }).run("people on X want one-tap approvals");

  assert.equal(result.agreed, true);
  assert.equal(result.turns.length, 4);
  assert.deepEqual(phone.sent.map((m) => m.text), [
    "🤖 ChatGPT: Yes, because approvals.",
    "🧠 Claude: Only for approvals, not chat.",
    "🤖 ChatGPT: Fair, your version is better.\n✓ converging",
    "🧠 Claude: Glad we landed there.\n✓ converging",
    "🤝 They converged\n\n✅ What they figured out\n• x\n\n👉 Recommendation\n• y\n• z",
  ]);
  assert.match(gpt.prompts[0], /people on X want one-tap approvals/, "evidence is shared");
  assert.match(claude.prompts[0], /ChatGPT: Yes, because approvals\./, "each sees the conversation so far");
  assert.equal(phone.typingOn, false);
});

test("it stops at the round limit without agreement", async () => {
  const phone = new FakePhone();
  const result = await new Discussion({ phone, speakers: { chatgpt: scripted([]).speaker, claude: scripted([]).speaker }, topic: "t", maxRounds: 2 }).run();
  assert.equal(result.turns.length, 4);
  assert.equal(result.agreed, false);
  assert.match(phone.last ?? "", /^🤝 After 2 rounds/);
});

test("in Proxenos: @grok researches first, your notes reach both, and the transcript is saved", async () => {
  const phone = new FakePhone();
  const gpt = scripted(["Case.\nSTANCE: DISAGREE", "Agreed.\nSTANCE: AGREE"]);
  const claude = scripted(["Challenge.\nSTANCE: DISAGREE", "Agreed too.\nSTANCE: AGREE"]);
  // Hold Claude's first turn so a note can arrive mid-discussion.
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const slowClaude: Speaker = { say: async (s, p) => (await held, claude.speaker.say(s, p)) };
  const grok: Worker = { run: async () => ({ status: "done", summary: "🔎 People on X ask for one-tap approvals.", link: "https://x.com/a/status/1" }) };
  const root = await mkdtemp(join(tmpdir(), "proxenos-discuss-"));
  const runner = new TaskRunner(phone, { chatgpt: grok, claude: grok, grok });
  const proxenos = attachProxenos({ phone, planner: { plan: async () => { throw new Error("not planned"); } }, runner, workspaceRoot: root, discuss: { speakers: { chatgpt: gpt.speaker, claude: slowClaude }, researcher: grok } });

  await phone.deliver("@grok check X, then @chatgpt and @claude debate whether agents need tapbacks");
  while (!phone.sent.some((m) => m.text.startsWith("🤖 ChatGPT"))) await new Promise((r) => setImmediate(r));
  await phone.deliver("focus on cost");
  release();
  await proxenos.discussionSettled();

  const texts = phone.sent.map((m) => m.text);
  assert.match(texts[0], /^🗣 @chatgpt and @claude will talk this over/);
  assert.ok(texts.includes("🔎 People on X ask for one-tap approvals."));
  assert.ok(texts.includes("https://x.com/a/status/1"));
  assert.ok(texts.includes("📝 Passing that to both of them."));
  assert.doesNotMatch(claude.prompts[0], /focus on cost/, "the turn already underway isn't changed");
  assert.match(gpt.prompts[1], /- focus on cost/, "the note reaches the next turn");
  assert.match(phone.last ?? "", /^🤝 They converged/);

  const [dir] = await readdir(root);
  const saved = await readFile(join(root, dir, "discussion.md"), "utf8");
  assert.match(saved, /\*\*Claude:\*\* Agreed too\. _\(agrees\)_/);
});

test("👎 stops a discussion mid-way", async () => {
  const phone = new FakePhone();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  const gpt: Speaker = { say: async () => (await held, "Case.\nSTANCE: DISAGREE") };
  const runner = new TaskRunner(phone, { chatgpt: gpt as never, claude: gpt as never, grok: gpt as never });
  const proxenos = attachProxenos({ phone, planner: { plan: async () => { throw new Error("no"); } }, runner, workspaceRoot: await mkdtemp(join(tmpdir(), "proxenos-discuss-")), discuss: { speakers: { chatgpt: gpt, claude: gpt } } });
  await phone.deliver("@chatgpt @claude debate pricing");
  await new Promise((r) => setImmediate(r));
  await phone.deliver("👎");
  release();
  await proxenos.discussionSettled();
  assert.ok(phone.sent.some((m) => m.text.startsWith("🛑 Stopped the discussion")));
  assert.ok(!phone.sent.some((m) => m.text.startsWith("🤝")), "no outcome after stopping");
});

test("the outcome becomes bullets, even from fenced or plain answers", () => {
  const fenced = '```json\n{"agreed": ["Platform layer matters"], "differ": ["ChatGPT: agencies first", "Claude: developers first"], "recommendation": "Pilot with agencies"}\n```';
  assert.equal(
    formatOutcome("🤝 After 4 rounds", parseOutcome(fenced)),
    "🤝 After 4 rounds\n\n✅ What they figured out\n• Platform layer matters\n\n❔ Still open\n• ChatGPT: agencies first\n• Claude: developers first\n\n👉 Recommendation\n• Pilot with agencies",
  );
  assert.deepEqual(parseOutcome("just text"), { agreed: [], differ: [], recommendation: ["just text"] });
});

test("a turn that mentions an X account gets that post's link, once", () => {
  const sources = ["https://x.com/usebland/status/111", "https://x.com/fromsinaimportx/status/222", "https://x.com/usebland/status/333"];
  assert.equal(
    withLinks("Building on @UseBland's demo and @fromsinaimportx's GUIs.", sources),
    "Building on @UseBland's demo and @fromsinaimportx's GUIs.\n🔗 @usebland: https://x.com/usebland/status/111\n🔗 @fromsinaimportx: https://x.com/fromsinaimportx/status/222",
  );
  assert.equal(withLinks("No accounts here.", sources), "No accounts here.");
  assert.equal(withLinks("See https://x.com/usebland/status/111 from @usebland", sources.slice(0, 1)), "See https://x.com/usebland/status/111 from @usebland");
});

test("turns are asked to build on each other, not to attack", () => {
  const prompt = turnPrompt("t", "e", [{ speaker: "chatgpt", text: "idea", agrees: false }], [], "claude", ["https://x.com/a/status/1"]);
  assert.match(prompt, /Start with what's valuable or true in ChatGPT's point/);
  assert.match(prompt, /Never call the other wrong/);
  assert.match(prompt, /- https:\/\/x\.com\/a\/status\/1/);
});

test("across a discussion, each account is linked only the first time", () => {
  const linked = new Set<string>();
  const sources = ["https://x.com/usebland/status/111"];
  assert.match(withLinks("Per @usebland, yes.", sources, linked), /🔗 @usebland/);
  assert.equal(withLinks("And @usebland again.", sources, linked), "And @usebland again.");
});
