import { test } from "node:test";
import assert from "node:assert/strict";
import { formatPlan, isBrief, validatePlan, type Plan } from "../src/plan.ts";

test("isBrief needs an assistant tag", () => {
  assert.equal(isBrief("@Claude build it"), true);
  assert.equal(isBrief("email me at a@claude.dev"), false);
  assert.equal(isBrief("build me a site"), false);
});

test("validatePlan rejects steps that use later or missing steps", () => {
  const plan = (uses: number[]): Plan => ({
    title: "t",
    steps: [
      { id: 1, worker: "claude", action: "a", output: "o", uses },
      { id: 2, worker: "you", action: "b", output: "o", uses: [1] },
    ],
  });
  assert.equal(validatePlan(plan([])), undefined);
  assert.match(validatePlan(plan([2])) ?? "", /doesn't come before/);
  assert.match(validatePlan({ title: "t", steps: [] }) ?? "", /no steps/);
});

test("a clarifying question is texted as-is", () => {
  assert.equal(formatPlan({ title: "t", steps: [], question: "Which site?" }), "Which site?");
});
