import { test } from "node:test";
import assert from "node:assert/strict";
import { FakePhone } from "../src/phone/fake.ts";
import type { Plan, Planner } from "../src/plan.ts";
import { attachRelay } from "../src/relay.ts";

const samplePlan: Plan = {
  title: "Agent night site",
  steps: [
    { id: 1, worker: "chatgpt", action: "make a hero image", output: "hero image", uses: [] },
    { id: 2, worker: "claude", action: "build a one-page site", output: "site", uses: [1] },
    { id: 3, worker: "you", action: "review the preview", output: "approval", uses: [2] },
  ],
};

function setup(planner: Planner = { plan: async () => samplePlan }) {
  const phone = new FakePhone();
  attachRelay({ phone, planner });
  return phone;
}

test("ping gets pong", async () => {
  const phone = setup();
  await phone.deliver("  Ping ");
  assert.equal(phone.last, "pong 🏓");
});

test("texts without @mentions get usage help", async () => {
  const phone = setup();
  await phone.deliver("hello");
  assert.match(phone.last ?? "", /Tag who should do what/);
});

test("a brief comes back as a numbered plan", async () => {
  let brief = "";
  const phone = setup({ plan: async (b) => ((brief = b), samplePlan) });
  await phone.deliver("@chatgpt make a hero image. @claude build a site with it.");
  assert.equal(brief, "@chatgpt make a hero image. @claude build a site with it.");
  assert.equal(phone.sent[0].text, "🧭 Planning…");
  assert.equal(
    phone.last,
    [
      "On it: Agent night site",
      "1. make a hero image · @chatgpt",
      "2. build a one-page site (uses #1) · @claude",
      "3. review the preview (uses #2) · 👀 you",
      "",
      "Nothing goes live without your OK.",
    ].join("\n"),
  );
});

test("a planner failure is reported, not thrown", async () => {
  const phone = setup({ plan: async () => { throw new Error("boom"); } });
  await phone.deliver("@claude do something");
  assert.match(phone.last ?? "", /couldn't plan/);
});
