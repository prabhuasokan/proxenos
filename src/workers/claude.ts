// @claude: runs Claude Code headlessly inside the task folder to build or edit the site.
// It can read and write files there but has no shell, so it can't install, deploy or publish.
import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import type { StepContext, StepResult, Worker } from "./worker.ts";

const run = promisify(execFile);

const PUBLISH = /\b(publish|deploy|launch|go live|ship)\b/i;

async function listFiles(root: string, dir = root): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  const nested = await Promise.all(
    entries.map((e) => (e.isDirectory() ? listFiles(root, join(dir, e.name)) : [relative(root, join(dir, e.name))])),
  );
  return nested.flat().sort();
}

export function buildPrompt({ task, step, inputs }: StepContext, assets: string[]) {
  const given = inputs.length
    ? inputs
        .map((i) => `- step ${i.step} (@${i.worker}, ${i.output}): ${i.summary ?? "no summary"}${i.files.length ? `; files: ${i.files.join(", ")}` : ""}`)
        .join("\n")
    : "- none";
  const images = assets.length
    ? `Use these images from earlier steps: ${assets.join(", ")}.`
    : "No images were provided; make tasteful CSS or inline SVG artwork instead of referencing missing files.";
  return `You are @claude, one of the workers coordinated by Relay.

Task: ${task.title}
The user's brief: ${task.brief}

Your step: ${step.action} (it should produce: ${step.output}).
Results from earlier steps:
${given}

${images}

Rules:
- Work only inside the current folder. The website lives in ./site, with ./site/index.html as the entry page.
- Keep it a static site: plain HTML, CSS and JS, no build step and no packages.
- Write the headline once, in HTML. Artwork carries no text, and nothing overlaps the headline.
- Don't invent facts the brief doesn't give (dates, times, addresses, prices). Leave a clear placeholder like "Date TBA".
- Don't deploy or publish anything.
- When you finish, reply with one or two plain sentences saying what you made, for a text message.`;
}

export class ClaudeCodeWorker implements Worker {
  private readonly model: string;

  constructor(model = process.env.RELAY_BUILDER_MODEL ?? "sonnet") {
    this.model = model;
  }

  async run(ctx: StepContext): Promise<StepResult> {
    if (PUBLISH.test(ctx.step.action)) {
      return { status: "skipped", summary: "Publishing isn't wired up yet (coming in M5), so the site stays local." };
    }
    const assets = (await listFiles(ctx.task.dir, join(ctx.task.dir, "assets"))).filter((f) => /\.(png|jpe?g|webp|gif|svg)$/i.test(f));
    try {
      const { stdout } = await run(
        "claude",
        [
          "-p", buildPrompt(ctx, assets),
          "--model", this.model,
          "--output-format", "json",
          "--tools", "Read,Write,Edit,Glob,Grep",
          "--permission-mode", "acceptEdits",
          "--no-session-persistence",
        ],
        { cwd: ctx.task.dir, timeout: 8 * 60_000, maxBuffer: 16 * 1024 * 1024 },
      );
      const result = JSON.parse(stdout) as { is_error?: boolean; result?: string };
      if (result.is_error) return { status: "failed", summary: result.result ?? "Claude Code reported an error" };
      const files = (await listFiles(ctx.task.dir, join(ctx.task.dir, "site")));
      if (!files.includes("site/index.html")) return { status: "failed", summary: "Claude Code finished without making site/index.html" };
      return { status: "done", summary: (result.result ?? "Built the site.").trim(), files };
    } catch (err) {
      return { status: "failed", summary: err instanceof Error ? err.message.split("\n")[0] : String(err) };
    }
  }
}
