// @grok: searches X for research and inspiration with xAI's x_search tool, and drafts posts
// that you publish yourself with one tap (an X "intent" link opens X with the text filled in).
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { WORKERS } from "../plan.ts";
import type { StepContext, StepResult, Worker } from "./worker.ts";

const WRITE_POST = /\b(write|draft|compose|prepare|create)\b.*\b(post|tweet|thread)\b|\b(post|tweet)\b.*\b(write|draft)\b|^post\b/i;
const MY_POSTS = /\b(my|mine|i've|i have|i posted|i wrote)\b/i;

export type GrokOptions = { apiKey: string; model?: string; baseUrl?: string; ownerHandle?: string };

/** X handles mentioned in the brief or step, minus the assistant tags. */
export function xHandles(text: string, ownerHandle?: string): string[] {
  const assistants = new Set<string>(WORKERS);
  const handles = [...text.matchAll(/(?:^|[^\w.])@([A-Za-z0-9_]{1,15})\b/g)].map((m) => m[1]).filter((h) => !assistants.has(h.toLowerCase()));
  if (ownerHandle && MY_POSTS.test(text)) handles.push(ownerHandle.replace(/^@/, ""));
  return [...new Set(handles)].slice(0, 20);
}

/** An X link that opens the post composer with the text filled in. */
export const intentLink = (text: string) => `https://x.com/intent/post?text=${encodeURIComponent(text)}`;

type ResponsesOutput = {
  output?: { type: string; content?: { type: string; text?: string; annotations?: { type: string; url?: string }[] }[] }[];
  citations?: string[];
};

/** The answer text and cited URLs from an xAI Responses API result. */
export function readResponse(out: ResponsesOutput) {
  const parts = (out.output ?? []).filter((o) => o.type === "message").flatMap((o) => o.content ?? []).filter((c) => c.type === "output_text");
  const text = parts.map((p) => p.text ?? "").join("\n").trim();
  const cited = [...parts.flatMap((p) => (p.annotations ?? []).map((a) => a.url)), ...(out.citations ?? [])];
  const urls = [...new Set(cited.filter((u): u is string => Boolean(u)))];
  return { text, urls };
}

/** Plain text for iMessage: drops citation markers and turns Markdown links and emphasis into text. */
export function plainText(s: string) {
  return s
    .replace(/\s*\[\[\d+\]\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/(\*\*|__)(.+?)\1/g, "$2")
    .replace(/[ \t]+\n/g, "\n")
    .trim();
}

const isPostUrl = (u: string) => /^https:\/\/(x|twitter)\.com\/[^/]+\/status\/\d+/.test(u);

export class GrokWorker implements Worker {
  private readonly opts: Required<Omit<GrokOptions, "ownerHandle">> & { ownerHandle?: string };

  constructor(opts: GrokOptions) {
    this.opts = { model: process.env.PROXENOS_GROK_MODEL ?? "grok-4.7", baseUrl: "https://api.x.ai/v1", ...opts };
  }

  run(ctx: StepContext): Promise<StepResult> {
    return WRITE_POST.test(ctx.step.action) ? this.draftPost(ctx) : this.search(ctx);
  }

  private async respond(input: string, tools: object[] = []): Promise<ResponsesOutput> {
    const res = await fetch(`${this.opts.baseUrl}/responses`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.opts.model, input: [{ role: "user", content: input }], tools, max_turns: 3 }),
      signal: AbortSignal.timeout(3 * 60_000),
    });
    const text = await res.text();
    if (!res.ok) {
      const message = (() => { try { const e = JSON.parse(text); return e.error?.message ?? e.error ?? e.message; } catch { return undefined; } })();
      throw new Error(`xAI ${res.status}: ${message ?? text.slice(0, 200)}`);
    }
    return JSON.parse(text);
  }

  private async search(ctx: StepContext): Promise<StepResult> {
    const { task, step, revision } = ctx;
    const handles = xHandles(`${step.action} ${task.brief}`, this.opts.ownerHandle);
    const tool: Record<string, unknown> = { type: "x_search", enable_image_understanding: true };
    if (handles.length) tool.allowed_x_handles = handles;
    try {
      const out = readResponse(
        await this.respond(
          `You are @grok, one worker coordinated by Proxenos. Search X for this step: ${step.action}.
The user's brief: "${task.brief}".${revision ? `\nThe user saw your last findings and asked: "${revision}". Search again with that in mind.` : ""}
Answer for a text message: at most 4 short lines. Name the posts you found (who, when, what they say) and describe any images in them that could inspire a design. Cite the posts.`,
          [tool],
        ),
      );
      if (!out.text) return { status: "failed", summary: "Grok returned no answer" };
      const posts = out.urls.filter(isPostUrl);
      await writeFile(join(task.dir, "x-research.md"), `# ${step.action}\n\n${out.text}\n\n${out.urls.map((u) => `- ${u}`).join("\n")}\n`);
      return { status: "done", summary: `🔎 ${plainText(out.text)}`, files: ["x-research.md"], link: posts[0], sources: posts };
    } catch (err) {
      return { status: "failed", summary: err instanceof Error ? err.message : String(err) };
    }
  }

  private async draftPost(ctx: StepContext): Promise<StepResult> {
    const { task, step, inputs, revision } = ctx;
    const live = inputs.map((i) => i.link).filter((l): l is string => Boolean(l) && !l!.includes("-preview.")).at(-1);
    const context = inputs.map((i) => `- step ${i.step} (@${i.worker}): ${i.summary ?? ""}`).join("\n");
    try {
      const out = readResponse(
        await this.respond(
          `You are @grok. Write one X post for this step: ${step.action}.
The user's brief: "${task.brief}".
What the other workers made:
${context || "- nothing yet"}
${live ? `Include this link at the end: ${live}` : ""}
${revision ? `The user saw your last draft and asked: "${revision}".\n` : ""}Under 260 characters, plain text, at most one emoji and two hashtags. Reply with the post text only.`,
        ),
      );
      const post = plainText(out.text).replace(/^["“]|["”]$/g, "").trim();
      if (!post) return { status: "failed", summary: "Grok returned no post" };
      await writeFile(join(task.dir, "post.txt"), post + "\n");
      return { status: "done", summary: `✍️ Draft post:\n\n${post}\n\nTap the link below to post it from your X account.`, files: ["post.txt"], link: intentLink(post) };
    } catch (err) {
      return { status: "failed", summary: err instanceof Error ? err.message : String(err) };
    }
  }
}
