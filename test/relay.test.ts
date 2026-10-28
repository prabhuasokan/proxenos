import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FakePhone } from "../src/phone/fake.ts";
import type { Plan, Planner } from "../src/plan.ts";
import { attachRelay } from "../src/relay.ts";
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
  const runner = new TaskRunner(phone, {
    chatgpt: { run: async () => ({ status: "done", summary: "Made hero.png", files: ["assets/hero.png"], image: "assets/hero.png" }) },
    claude: { run: async (ctx) => (seen.push(ctx.inputs), { status: "done", summary: "Built the site", files: ["site/index.html"], link: "https://site-preview.vercel.app" }) },
    grok: done("Drafted the post"),
  });
  const workspaceRoot = await mkdtemp(join(tmpdir(), "relay-test-"));
  attachRelay({ phone, planner, runner, workspaceRoot });
  return { phone, runner, seen };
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
    "👀 Your turn: review the site.\nReply “ok” to continue.",
  ]);
  // The image went into the thread before @claude started on it.
  const imageAt = phone.sent.findIndex((m) => m.image?.endsWith("assets/hero.png"));
  const claudeAt = phone.sent.findIndex((m) => m.text.startsWith("⏳ @claude"));
  assert.ok(imageAt > 0 && imageAt < claudeAt, "image is sent before the site step starts");
  // The site step was handed the image step's output.
  assert.deepEqual(seen, [[{ step: 1, worker: "chatgpt", output: "hero image", summary: "Made hero.png", files: ["assets/hero.png"], link: undefined }]]);

  await phone.deliver("status");
  assert.match(phone.last ?? "", /✅ 2\. build a one-page site\n👀 3\. review the site\n◻️ 4\./);

  await phone.deliver("bigger headline");
  assert.match(phone.last ?? "", /coming in M7/);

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
  attachRelay({ phone, planner: { plan: async () => samplePlan }, runner, workspaceRoot: await mkdtemp(join(tmpdir(), "relay-test-")) });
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
  attachRelay({ phone, planner: { plan: async () => samplePlan }, runner, workspaceRoot: await mkdtemp(join(tmpdir(), "relay-test-")) });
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
