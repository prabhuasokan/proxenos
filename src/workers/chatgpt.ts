// @chatgpt: makes images with OpenAI's image API and writes concepts with its chat API.
// Images land in the task's assets/ folder, where @claude picks them up.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { StepContext, StepResult, Worker } from "./worker.ts";

const IMAGE = /\b(image|picture|photo|illustration|artwork|art|logo|poster|visual|graphic|imagery|hero)\b/i;

export type ChatGPTOptions = {
  apiKey: string;
  imageModel?: string;
  textModel?: string;
  baseUrl?: string;
};

export function imagePrompt({ task, step, inputs, revision }: StepContext) {
  const found = inputs.filter((i) => i.summary).map((i) => `- from @${i.worker}: ${i.summary}`).join("\n");
  return `${step.action}. Context, the user's brief: "${task.brief}".${found ? `\nUse these findings from earlier steps as inspiration:\n${found}` : ""}${revision ? `\nThe user saw the previous version and asked for this change: "${revision}".` : ""}
Wide 3:2 hero artwork for a web page. Rich, polished and specific to the subject.
Do not draw any words, letters, logos or UI: the page adds its own headline on top.
Leave calm space in the middle third for a headline to sit over the image.`;
}

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "image";

export class ChatGPTWorker implements Worker {
  private readonly opts: Required<ChatGPTOptions>;

  constructor(opts: ChatGPTOptions) {
    this.opts = {
      imageModel: process.env.PROXENOS_IMAGE_MODEL ?? "gpt-image-2",
      textModel: process.env.PROXENOS_CHATGPT_MODEL ?? "gpt-5.5",
      baseUrl: "https://api.openai.com/v1",
      ...opts,
    };
  }

  run(ctx: StepContext): Promise<StepResult> {
    return IMAGE.test(`${ctx.step.action} ${ctx.step.output}`) ? this.image(ctx) : this.write(ctx);
  }

  private async post(path: string, body: object) {
    const res = await fetch(`${this.opts.baseUrl}${path}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(3 * 60_000),
    });
    const text = await res.text();
    if (!res.ok) {
      const message = (() => { try { return JSON.parse(text).error?.message; } catch { return undefined; } })();
      throw new Error(`OpenAI ${res.status}: ${message ?? text.slice(0, 200)}`);
    }
    return JSON.parse(text);
  }

  private async image(ctx: StepContext): Promise<StepResult> {
    try {
      const out = await this.post("/images/generations", {
        model: this.opts.imageModel,
        prompt: imagePrompt(ctx),
        size: "1536x1024",
        n: 1,
      });
      const b64: string | undefined = out.data?.[0]?.b64_json;
      if (!b64) return { status: "failed", summary: "OpenAI returned no image" };
      const file = `assets/${slug(ctx.step.output)}.png`;
      await mkdir(join(ctx.task.dir, "assets"), { recursive: true });
      await writeFile(join(ctx.task.dir, file), Buffer.from(b64, "base64"));
      return { status: "done", summary: `🎨 Made ${file}. Handing it on.`, files: [file], image: file };
    } catch (err) {
      return { status: "failed", summary: err instanceof Error ? err.message : String(err) };
    }
  }

  private async write(ctx: StepContext): Promise<StepResult> {
    try {
      const out = await this.post("/chat/completions", {
        model: this.opts.textModel,
        messages: [
          { role: "system", content: "You are @chatgpt, one worker coordinated by Proxenos. Reply in concise Markdown the next worker can build from." },
          { role: "user", content: `Brief: ${ctx.task.brief}\n\nYour step: ${ctx.step.action} (produce: ${ctx.step.output}).` },
        ],
      });
      const text: string = out.choices?.[0]?.message?.content ?? "";
      if (!text.trim()) return { status: "failed", summary: "OpenAI returned an empty answer" };
      const file = `${slug(ctx.step.output)}.md`;
      await writeFile(join(ctx.task.dir, file), text);
      const first = text.replace(/[#*_`>]/g, "").trim().split("\n").find((l) => l.trim()) ?? "";
      return { status: "done", summary: `Wrote ${file}: ${first.slice(0, 160)}`, files: [file] };
    } catch (err) {
      return { status: "failed", summary: err instanceof Error ? err.message : String(err) };
    }
  }
}
