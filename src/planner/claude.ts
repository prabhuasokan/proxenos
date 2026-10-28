// Plans briefs with Claude through Claude Code's headless mode (`claude -p`),
// so it runs on the owner's existing Claude login with no extra API key.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { PLAN_SCHEMA, validatePlan, type Plan, type Planner } from "../plan.ts";

const run = promisify(execFile);

const SYSTEM = `You are Proxenos's coordinator. The user texts you a brief from iMessage and tags assistants.
Turn it into an ordered plan of steps. Available workers:
- chatgpt: writes and refines ideas, generates images
- claude: builds and edits code, websites and demos, and deploys previews
- grok: searches X (posts, replies, accounts, and the images in posts) for research or inspiration, and drafts posts for X
  that the user publishes with one tap
- you: the user; reviews or approves before anything is published or posted

Rules:
- Assign each tagged assistant the work the brief gives it. Untagged work goes to the best-suited worker.
- Order steps so every step comes after the steps whose outputs it needs, and list those in "uses".
- Add a "you" review step before anything goes public (publishing a site, posting), and wherever the brief asks to see results first.
- When the brief builds a site or demo that is meant to go live (it mentions going live, launching, publishing or shipping, or asks to review before it goes live), end with a claude step "publish the site" after the review.
- Keep X handles the user names (like @photonHQ) in the grok step's action, so the search can target them.
- A post that announces something comes after it is live, and uses that step.
- Keep "action" a short lowercase imperative (under 8 words) and "output" a 1-3 word noun.
- Briefs marked as voice notes come from speech-to-text, so names may be misheard: "croc", "crock" or "rock" mean grok, "clock" or "cloud" mean claude, "chat GPT" means chatgpt, and "photon HQ", "put on HQ" or "photo on HQ" mean the X account @photonHQ. Plan what the user meant.
- If the brief is too unclear to plan, return no steps and one short clarifying question.`;

export class ClaudePlanner implements Planner {
  private readonly model: string;

  constructor(model = process.env.PROXENOS_PLANNER_MODEL ?? "haiku") {
    this.model = model;
  }

  async plan(brief: string): Promise<Plan> {
    const { stdout } = await run(
      "claude",
      [
        "-p", brief,
        "--model", this.model,
        "--output-format", "json",
        "--json-schema", JSON.stringify(PLAN_SCHEMA),
        "--system-prompt", SYSTEM,
        "--tools", "",
        "--no-session-persistence",
      ],
      { timeout: 90_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const result = JSON.parse(stdout) as { is_error?: boolean; structured_output?: Plan; result?: string };
    if (result.is_error || !result.structured_output) {
      throw new Error(`planner failed: ${result.result ?? "no structured output"}`);
    }
    const plan = result.structured_output;
    const problem = validatePlan(plan);
    if (problem) throw new Error(`planner returned an invalid plan: ${problem}`);
    return plan;
  }
}
