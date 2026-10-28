// The two voices in a discussion: ChatGPT through OpenAI's API, Claude through Claude Code's
// headless mode on the owner's login (no tools, so it only talks).
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { Speaker } from "./discussion.ts";

const run = promisify(execFile);

export class OpenAISpeaker implements Speaker {
  private readonly apiKey: string;
  private readonly model: string;

  constructor(apiKey: string, model = process.env.PROXENOS_CHATGPT_MODEL ?? "gpt-5.5") {
    this.apiKey = apiKey;
    this.model = model;
  }

  async say(system: string, prompt: string) {
    const res = await fetch("https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: { Authorization: `Bearer ${this.apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: this.model, messages: [{ role: "system", content: system }, { role: "user", content: prompt }] }),
      signal: AbortSignal.timeout(2 * 60_000),
    });
    const body = await res.text();
    if (!res.ok) throw new Error(`OpenAI ${res.status}: ${body.slice(0, 200)}`);
    return (JSON.parse(body).choices?.[0]?.message?.content ?? "").trim();
  }
}

export class ClaudeSpeaker implements Speaker {
  private readonly model: string;

  constructor(model = process.env.PROXENOS_DISCUSS_CLAUDE_MODEL ?? "sonnet") {
    this.model = model;
  }

  async say(system: string, prompt: string) {
    const { stdout } = await run(
      "claude",
      ["-p", prompt, "--model", this.model, "--output-format", "json", "--system-prompt", system, "--tools", "", "--no-session-persistence"],
      { timeout: 2 * 60_000, maxBuffer: 4 * 1024 * 1024 },
    );
    const out = JSON.parse(stdout) as { is_error?: boolean; result?: string };
    if (out.is_error) throw new Error(`Claude: ${out.result ?? "error"}`);
    return (out.result ?? "").trim();
  }
}
