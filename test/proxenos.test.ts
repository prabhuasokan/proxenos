import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakePhone } from "../src/phone/fake.ts";
import type { Plan, Planner } from "../src/plan.ts";
import { attachProxenos, commandOf, isOnlySymbols, normalizeVoice } from "../src/proxenos.ts";
import { TaskRunner } from "../src/runner.ts";
import type { Worker } from "../src/workers/worker.ts";

const samplePlan: Plan = {
  title: "Agent night site",
  steps: [
    { id: 1, worker: "chatgpt", action: "make a hero image", output: "hero image", uses: [] },
    { id: 2, worker: "claude", action: "build a one-page site", output: "site", uses: [1] },
    { id: 3, worker: "you", action: "review the site", output: "approval", uses: [2] },
    { id: 4, worker: "grok", action: "write the launch post", output: "post", uses: [2] },
  ],
};

const done = (summary: string, files: string[] = []): Worker => ({ run: async () => ({ status: "done", summary, files }) });

async function setup(planner: Planner = { plan: async () => samplePlan }) {
  const phone = new FakePhone();
  const seen: unknown[] = [];
  const revisions: { worker: string; revision?: string }[] = [];
  const runner = new TaskRunner(phone, {
    chatgpt: { run: async (ctx) => (revisions.push({ worker: "chatgpt", revision: ctx.revision }), { status: "done", summary: "Made hero.png", files: ["assets/hero.png"], image: "assets/hero.png" }) },
    claude: {
      run: async (ctx) => {
        if (!ctx.revision) seen.push(ctx.inputs);
        revisions.push({ worker: "claude", revision: ctx.revision });
        return { status: "done", summary: ctx.revision ? "Made the headline bigger" : "Built the site", files: ["site/index.html"], link: "https://site-preview.vercel.app" };
      },
    },
    grok: done("Drafted the post"),
  });
  const workspaceRoot = await mkdtemp(join(tmpdir(), "proxenos-test-"));
  attachProxenos({ phone, planner, runner, workspaceRoot });
  return { phone, runner, seen, revisions };
}

const texts = (phone: FakePhone) => phone.sent.map((m) => m.text);

test("ping gets pong", async () => {
  const { phone } = await setup();
  await phone.deliver("  Ping ");
  assert.equal(phone.last, "pong 🏓");
});

test("texts without @mentions get usage help", async () => {
  const { phone } = await setup();
  await phone.deliver("hello");
  assert.match(phone.last ?? "", /Tag who should do what/);
});

test("a brief is planned, run, paused for review, then finished on ok", async () => {
  const { phone, runner, seen } = await setup();
  await phone.deliver("@chatgpt make a hero image. @claude build a site with it.");
  await runner.settled;

  assert.deepEqual(texts(phone).slice(0, 2), [
    "🧭 Planning…",
    [
      "On it: Agent night site",
      "1. make a hero image · @chatgpt",
      "2. build a one-page site (uses #1) · @claude",
      "3. review the site (uses #2) · 👀 you",
      "4. write the launch post (uses #2) · @grok",
      "",
      "Nothing goes live without your OK.",
    ].join("\n"),
  ]);
  assert.deepEqual(texts(phone).slice(-3), [
    "✅ 2. Built the site",
    "https://site-preview.vercel.app", // its own message, so iMessage shows a link card
    "👀 Your turn: review the site.\n👍 to continue · 🔁 for another take · 👎 to stop\nOr tell me what to change, by text or voice note.",
  ]);
  // The image went into the thread before @claude started on it.
  const imageAt = phone.sent.findIndex((m) => m.image?.endsWith("assets/hero.png"));
  const claudeAt = phone.sent.findIndex((m) => m.text.startsWith("⏳ @claude"));
  assert.ok(imageAt > 0 && imageAt < claudeAt, "image is sent before the site step starts");
  // The site step was handed the image step's output.
  assert.deepEqual(seen, [[{ step: 1, worker: "chatgpt", output: "hero image", summary: "Made hero.png", files: ["assets/hero.png"], link: undefined }]]);

  await phone.deliver("status");
  assert.match(phone.last ?? "", /✅ 2\. build a one-page site\n👀 3\. review the site\n◻️ 4\./);

  await phone.deliver("ok");
  await runner.settled;
  assert.ok(texts(phone).includes("✅ 4. Drafted the post"));
  assert.match(phone.last ?? "", /^🎉 Done: Agent night site/);

  const record = JSON.parse(await readFile(join(runner.lastTask!.dir, "task.json"), "utf8"));
  assert.deepEqual(record.steps.map((s: { status: string }) => s.status), ["done", "done", "done", "done"]);
});

test("a second brief while one is running is turned away", async () => {
  let release!: () => void;
  const phone = new FakePhone();
  const runner = new TaskRunner(phone, {
    chatgpt: done("img"),
    claude: { run: () => new Promise((r) => (release = () => r({ status: "done", summary: "built" }))) },
    grok: done("post"),
  });
  attachProxenos({ phone, planner: { plan: async () => samplePlan }, runner, workspaceRoot: await mkdtemp(join(tmpdir(), "proxenos-test-")) });
  await phone.deliver("@claude first");
  while (!release) await new Promise((r) => setImmediate(r)); // wait until the site step is running
  await phone.deliver("@claude second");
  assert.match(phone.last ?? "", /Still working on “Agent night site”/);
  release();
  await runner.settled;
});

test("a failed step stops the task", async () => {
  const phone = new FakePhone();
  const runner = new TaskRunner(phone, {
    chatgpt: done("img"),
    claude: { run: async () => ({ status: "failed", summary: "no index.html" }) },
    grok: done("post"),
  });
  attachProxenos({ phone, planner: { plan: async () => samplePlan }, runner, workspaceRoot: await mkdtemp(join(tmpdir(), "proxenos-test-")) });
  await phone.deliver("@claude build");
  await runner.settled;
  assert.match(phone.last ?? "", /2\. build a one-page site failed: no index.html/);
  assert.equal(runner.active, undefined);
});

test("a planner failure is reported, not thrown", async () => {
  const { phone } = await setup({ plan: async () => { throw new Error("boom"); } });
  await phone.deliver("@claude do something");
  assert.match(phone.last ?? "", /couldn't plan/);
});

test("a change during review re-runs the build and asks again", async () => {
  const { phone, runner, revisions } = await setup();
  await phone.deliver("@chatgpt make a hero image. @claude build a site with it.");
  await runner.settled;
  const before = phone.sent.length;

  await phone.deliver("make the headline bigger");
  await runner.settled;
  assert.deepEqual(texts(phone).slice(before), [
    "✏️ On it: “make the headline bigger”",
    "⏳ @claude: revising site…",
    "✅ 2. Made the headline bigger",
    "https://site-preview.vercel.app",
    "👀 That's v2. Reply 👍 to continue, or send more changes.",
  ]);
  assert.deepEqual(revisions.at(-1), { worker: "claude", revision: "make the headline bigger" });
  assert.ok(runner.waitingOnYou, "still in review");

  await phone.deliver("ok");
  await runner.settled;
  assert.match(phone.last ?? "", /^🎉 Done/);
});

test("a change about the image re-runs @chatgpt, then @claude with the new image", async () => {
  const { phone, runner, revisions } = await setup();
  await phone.deliver("@chatgpt make a hero image. @claude build a site with it.");
  await runner.settled;
  revisions.length = 0;

  await phone.deliver("use a warmer image with more corgis");
  await runner.settled;
  assert.deepEqual(revisions.map((r) => r.worker), ["chatgpt", "claude"]);
  assert.equal(revisions[0].revision, "use a warmer image with more corgis");
  assert.match(revisions[1].revision ?? "", /new image was just made/);
  assert.ok(phone.sent.filter((m) => m.image).length === 2, "the new image is sent too");
});

test("texts while a change is being applied are held off", async () => {
  let release!: () => void;
  const phone = new FakePhone();
  const runner = new TaskRunner(phone, {
    chatgpt: done("img"),
    claude: {
      run: (ctx) =>
        ctx.revision
          ? new Promise((r) => (release = () => r({ status: "done", summary: "changed" })))
          : Promise.resolve({ status: "done", summary: "built" }),
    },
    grok: done("post"),
  });
  attachProxenos({ phone, planner: { plan: async () => samplePlan }, runner, workspaceRoot: await mkdtemp(join(tmpdir(), "proxenos-test-")) });
  await phone.deliver("@claude build");
  await runner.settled;
  await phone.deliver("bigger headline");
  while (!release) await new Promise((r) => setImmediate(r));
  await phone.deliver("ok");
  assert.match(phone.last ?? "", /Still applying your last change/);
  release();
  await runner.settled;
  assert.ok(runner.waitingOnYou, "the early ok didn't skip the review");
});

test("a failed change keeps the previous version and stays in review", async () => {
  const phone = new FakePhone();
  const runner = new TaskRunner(phone, {
    chatgpt: done("img"),
    claude: { run: async (ctx) => (ctx.revision ? { status: "failed", summary: "timed out" } : { status: "done", summary: "built" }) },
    grok: done("post"),
  });
  attachProxenos({ phone, planner: { plan: async () => samplePlan }, runner, workspaceRoot: await mkdtemp(join(tmpdir(), "proxenos-test-")) });
  await phone.deliver("@claude build");
  await runner.settled;
  await phone.deliver("bigger headline");
  await runner.settled;
  assert.match(phone.last ?? "", /The change didn't work: timed out\nThe previous version is still there/);
  assert.equal(runner.active!.steps[1].status, "done");
  assert.ok(runner.waitingOnYou);
});

test("one-emoji and spoken replies read as commands", () => {
  assert.equal(commandOf("👍"), "approve");
  assert.equal(commandOf("❤️"), "approve");
  assert.equal(commandOf("Ship it."), "approve");
  assert.equal(commandOf("🔁"), "redo");
  assert.equal(commandOf("Try again!"), "redo");
  assert.equal(commandOf("👎"), "stop");
  assert.equal(commandOf("❓"), "status");
  assert.equal(commandOf("make the headline bigger"), undefined);
});

test("voice transcripts get their @tags back, including common mishearings", () => {
  assert.equal(normalizeVoice("At Claude build a site and hey chat GPT make an image"), "@claude build a site and @chatgpt make an image");
  assert.equal(normalizeVoice("Add crock find put on HQ's latest post"), "@grok find put on HQ's latest post");
  assert.equal(normalizeVoice("At croc find photo on HQ's latest post"), "@grok find photo on HQ's latest post");
  assert.equal(normalizeVoice("Add Clock, build a one-page site"), "@claude, build a one-page site");
});

test("a voice note without a recognisable tag is still planned, marked as speech", async () => {
  let brief = "";
  const { phone, runner } = await setup({ plan: async (b) => ((brief = b), samplePlan) });
  await phone.deliver("find the latest post from photo on HQ", { voice: true });
  await runner.settled;
  assert.match(brief, /^\(voice note, transcribed; names may be misheard\) find the latest post/);
});

test("👍 approves, a voice note revises, and the typing bubble shows while workers run", async () => {
  const { phone, runner, revisions } = await setup();
  let typedDuringRun = false;
  const original = phone.typing.bind(phone);
  phone.typing = async (on) => { if (on) typedDuringRun = true; return original(on); };

  await phone.deliver("at claude build a site", { voice: true });
  await runner.settled;
  assert.match(phone.sent[0].text, /^🎙 Heard: “@claude build a site”/);
  assert.ok(typedDuringRun, "typing was shown while a worker ran");
  assert.equal(phone.typingOn, false, "and hidden afterwards");

  await phone.deliver("Make the headline bigger.", { voice: true });
  await runner.settled;
  assert.equal(revisions.at(-1)?.revision, "Make the headline bigger.");

  await phone.deliver("👍");
  await runner.settled;
  assert.match(phone.last ?? "", /^🎉 Done/);
});

test("🔁 asks the reviewed step for another take, 👎 stops the task", async () => {
  const { phone, runner, revisions } = await setup();
  await phone.deliver("@claude build a site");
  await runner.settled;
  await phone.deliver("🔁");
  await runner.settled;
  assert.match(revisions.at(-1)?.revision ?? "", /fresh, noticeably different take/);

  await phone.deliver("👎");
  assert.match(phone.last ?? "", /^🛑 Stopped “Agent night site”/);
  assert.equal(runner.active, undefined);
  const record = JSON.parse(await readFile(join(runner.lastTask!.dir, "task.json"), "utf8"));
  assert.deepEqual(record.steps.map((s: { status: string }) => s.status), ["done", "done", "skipped", "skipped"]);
});

test("reviewing @grok's findings revises the search, not the site", async () => {
  const phone = new FakePhone();
  const asked: { worker: string; revision?: string }[] = [];
  const runner = new TaskRunner(phone, {
    chatgpt: done("img"),
    claude: done("site"),
    grok: { run: async (ctx) => (asked.push({ worker: "grok", revision: ctx.revision }), { status: "done", summary: "found posts" }) },
  });
  const plan: Plan = {
    title: "Research",
    steps: [
      { id: 1, worker: "grok", action: "find replies on X", output: "replies", uses: [] },
      { id: 2, worker: "you", action: "review the replies found", output: "approval", uses: [1] },
    ],
  };
  attachProxenos({ phone, planner: { plan: async () => plan }, runner, workspaceRoot: await mkdtemp(join(tmpdir(), "proxenos-test-")) });
  await phone.deliver("@grok find replies");
  await runner.settled;
  await phone.deliver("only ones from this week");
  await runner.settled;
  assert.deepEqual(asked.at(-1), { worker: "grok", revision: "only ones from this week" });
});

test("skin-toned emoji from an iPhone still read as commands", () => {
  assert.equal(commandOf("👍🏻"), "approve");
  assert.equal(commandOf("👍🏽"), "approve");
  assert.equal(commandOf("👎🏻"), "stop");
  assert.equal(commandOf("👎🏿"), "stop");
  assert.equal(commandOf("❤️"), "approve");
  assert.equal(commandOf("👌🏼"), "approve");
});

test("an emoji-only reply that isn't a command doesn't start a revision", async () => {
  const { phone, runner, revisions } = await setup();
  await phone.deliver("@claude build a site");
  await runner.settled;
  const before = revisions.length;
  await phone.deliver("🤔");
  assert.match(phone.last ?? "", /^I didn't catch that/);
  assert.equal(revisions.length, before);
  assert.ok(isOnlySymbols("🤔!") && !isOnlySymbols("bigger 🔥"));
});

test("👎🏻 during review stops the task instead of revising", async () => {
  const { phone, runner, revisions } = await setup();
  await phone.deliver("@claude build a site");
  await runner.settled;
  const before = revisions.length;
  await phone.deliver("👎🏻");
  assert.match(phone.last ?? "", /^🛑 Stopped/);
  assert.equal(revisions.length, before);
});

test("a new @request during review isn't applied as a change", async () => {
  const { phone, runner, revisions } = await setup();
  await phone.deliver("@chatgpt make a hero image. @claude build a site with it.");
  await runner.settled;
  const before = revisions.length;

  await phone.deliver("@grok find the latest post from @photonHQ");
  assert.match(phone.last ?? "", /^That looks like a new request/);
  assert.equal(revisions.length, before, "nothing was revised");

  await phone.deliver("@claude make the headline bigger");
  await runner.settled;
  assert.equal(revisions.at(-1)?.revision, "@claude make the headline bigger", "tagging the reviewed assistant is still a change");
});
