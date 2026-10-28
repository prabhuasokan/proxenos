// @claude: runs Claude Code headlessly inside the task folder to build or edit the site.
// It can read and write files there but has no shell, so it can't install, deploy or publish.
import { execFile } from "node:child_process";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { promisify } from "node:util";
import type { Deployer } from "../deploy/vercel.ts";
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

/** Copies the task's assets into site/assets, since only the site folder is deployed. */
export async function syncAssets(taskDir: string) {
  const files = (await listFiles(taskDir, join(taskDir, "assets"))).filter((f) => IMAGE_FILE.test(f));
  if (files.length) {
    await mkdir(join(taskDir, "site", "assets"), { recursive: true });
    await Promise.all(files.map((f) => cp(join(taskDir, f), join(taskDir, "site", f))));
  }
  return files.map((f) => `site/${f}`);
}

/** Points any "../assets/" references in the built pages at the copies inside site/assets. */
export async function fixAssetRefs(taskDir: string) {
  const pages = (await listFiles(taskDir, join(taskDir, "site"))).filter((f) => /\.(html|css|js)$/i.test(f));
  for (const page of pages) {
    const path = join(taskDir, page);
    const text = await readFile(path, "utf8");
    const fixed = text.replace(/(\.\.\/)+assets\//g, "assets/");
    if (fixed !== text) await writeFile(path, fixed);
  }
}

const IMAGE_FILE = /\.(png|jpe?g|webp|gif|svg)$/i;

export function buildPrompt({ task, step, inputs, revision }: StepContext, assets: string[]) {
  const given = inputs.length
    ? inputs
        .map((i) => `- step ${i.step} (@${i.worker}, ${i.output}): ${i.summary ?? "no summary"}${i.files.length ? `; files: ${i.files.join(", ")}` : ""}`)
        .join("\n")
    : "- none";
  const images = assets.length
    ? `Use these images from earlier steps: ${assets.map((a) => `./${a}`).join(", ")}. Reference them from site/index.html as ${assets.map((a) => `"${a.replace(/^site\//, "")}"`).join(", ")}.`
    : "No images were provided; make tasteful CSS or inline SVG artwork instead of referencing missing files.";
  return `You are @claude, one of the workers coordinated by Proxenos.

Task: ${task.title}
The user's brief: ${task.brief}

Your step: ${step.action} (it should produce: ${step.output}).
Results from earlier steps:
${given}

${images}
${revision ? `
The user reviewed the current site in ./site and asked for this change: "${revision}"
Make that change to the existing site. Keep everything else as it is, and don't start over.
` : ""}
Rules:
- Work only inside the current folder. The website lives in ./site, with ./site/index.html as the entry page.
- Only ./site is deployed, so the page may only reference files inside ./site (never "../").
- Keep it a static site: plain HTML, CSS and JS, no build step and no packages.
- Write the headline once, in HTML. Artwork carries no text, and nothing overlaps the headline.
- Don't invent facts the brief doesn't give (dates, times, addresses, prices). Leave a clear placeholder like "Date TBA".
- Don't deploy or publish anything.
- When you finish, reply with one or two plain sentences saying what you made${revision ? " or changed" : ""}, for a text message.`;
}

export class ClaudeCodeWorker implements Worker {
  private readonly model: string;
  private readonly deployer?: Deployer;

  constructor(opts: { deployer?: Deployer; model?: string } = {}) {
    this.model = opts.model ?? process.env.PROXENOS_BUILDER_MODEL ?? "sonnet";
    this.deployer = opts.deployer;
  }

  async run(ctx: StepContext): Promise<StepResult> {
    if (PUBLISH.test(ctx.step.action)) return this.publish(ctx);
    const assets = await syncAssets(ctx.task.dir);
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
      await syncAssets(ctx.task.dir);
      await fixAssetRefs(ctx.task.dir);
      const files = await listFiles(ctx.task.dir, join(ctx.task.dir, "site"));
      if (!files.includes("site/index.html")) return { status: "failed", summary: "Claude Code finished without making site/index.html" };
      const summary = (result.result ?? "Built the site.").trim();
      return { status: "done", summary, files, link: await this.preview(ctx) };
    } catch (err) {
      return { status: "failed", summary: errorLine(err) };
    }
  }

  /** Deploys the current site to the task's preview project; a failed preview doesn't fail the build. */
  private async preview(ctx: StepContext): Promise<string | undefined> {
    if (!this.deployer) return undefined;
    try {
      await syncAssets(ctx.task.dir);
      const url = await this.deployer.deploy(join(ctx.task.dir, "site"), `${ctx.task.title} preview`);
      return `${url}?v=${Date.now().toString(36)}`; // a fresh query so iMessage shows the new version's card
    } catch (err) {
      console.error("[proxenos] preview deploy failed:", err instanceof Error ? err.message : err);
      return undefined;
    }
  }

  private async publish(ctx: StepContext): Promise<StepResult> {
    if (!this.deployer) return { status: "skipped", summary: "Publishing isn't set up (no VERCEL_TOKEN), so the site stays local." };
    const files = await listFiles(ctx.task.dir, join(ctx.task.dir, "site"));
    if (!files.includes("site/index.html")) return { status: "failed", summary: "There's no site to publish yet." };
    try {
      await syncAssets(ctx.task.dir);
      const url = await this.deployer.deploy(join(ctx.task.dir, "site"), ctx.task.title);
      return { status: "done", summary: "🚀 The site is live.", files, link: url };
    } catch (err) {
      return { status: "failed", summary: errorLine(err) };
    }
  }
}

const errorLine = (err: unknown) => (err instanceof Error ? err.message.split("\n")[0] : String(err));
