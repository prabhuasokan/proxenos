// A plan is the coordinator's reading of a brief: who does what, in what order,
// and which earlier outputs each step needs.

export const WORKERS = ["chatgpt", "claude", "grok", "you"] as const;
export type Worker = (typeof WORKERS)[number];

export type Step = {
  id: number;
  worker: Worker;
  action: string; // short imperative, e.g. "make a hero image"
  output: string; // what the step produces, e.g. "hero image"
  uses: number[]; // ids of earlier steps whose outputs this step needs
};

export type Plan = {
  title: string;
  steps: Step[];
  question?: string; // set instead of steps when the brief is too unclear to plan
};

/** JSON Schema handed to the model so its answer always parses as a Plan. */
export const PLAN_SCHEMA = {
  type: "object",
  additionalProperties: false,
  properties: {
    title: { type: "string", description: "3-6 word name for the task" },
    question: { type: "string", description: "Only when the brief cannot be planned: one short clarifying question" },
    steps: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        properties: {
          id: { type: "integer", minimum: 1 },
          worker: { type: "string", enum: [...WORKERS] },
          action: { type: "string" },
          output: { type: "string" },
          uses: { type: "array", items: { type: "integer" } },
        },
        required: ["id", "worker", "action", "output", "uses"],
      },
    },
  },
  required: ["title", "steps"],
} as const;

export interface Planner {
  plan(brief: string): Promise<Plan>;
}

const WORKER_LABEL: Record<Worker, string> = {
  chatgpt: "@chatgpt",
  claude: "@claude",
  grok: "@grok",
  you: "you",
};

/** Looks like a brief when it tags at least one assistant. */
export function isBrief(text: string) {
  return /(^|[^\w.])@(chatgpt|claude|grok)\b/i.test(text); // "a@claude.dev" is an email, not a tag
}

/** Rejects plans that reference missing or later steps, so execution can trust the order. */
export function validatePlan(plan: Plan): string | undefined {
  if (plan.question) return undefined;
  if (plan.steps.length === 0) return "plan has no steps";
  const seen = new Set<number>();
  for (const step of plan.steps) {
    if (seen.has(step.id)) return `step ${step.id} appears twice`;
    for (const dep of step.uses) {
      if (!seen.has(dep)) return `step ${step.id} uses step ${dep}, which doesn't come before it`;
    }
    seen.add(step.id);
  }
  return undefined;
}

/** The plan as Proxenos texts it. */
export function formatPlan(plan: Plan): string {
  if (plan.question) return plan.question;
  const lines = plan.steps.map((s, i) => {
    const uses = s.uses.length ? ` (uses ${s.uses.map((d) => `#${d}`).join(", ")})` : "";
    const who = s.worker === "you" ? "👀 you" : WORKER_LABEL[s.worker];
    return `${i + 1}. ${s.action}${uses} · ${who}`;
  });
  return [`On it: ${plan.title}`, ...lines, "", "Nothing goes live without your OK."].join("\n");
}
