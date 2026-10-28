// Transcribes iMessage voice notes when Apple didn't attach a transcript.
// iMessage audio is Apple's CAF format, which OpenAI doesn't accept, so it's converted to
// AAC first with macOS's built-in afconvert.
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export type Transcribe = (audio: Buffer, contentType: string) => Promise<string | undefined>;

// Names the transcriber would otherwise mishear ("Add Clock" for "At Claude").
const HINT = "Voice commands to Proxenos that tag AI assistants: at Claude, at ChatGPT, at Grok. Words like ship it, redo, stop, headline, preview.";

export function openAITranscriber(apiKey: string, model = process.env.PROXENOS_TRANSCRIBE_MODEL ?? "gpt-4o-mini-transcribe"): Transcribe {
  return async (audio, contentType) => {
    const dir = await mkdtemp(join(tmpdir(), "proxenos-voice-"));
    try {
      let file = join(dir, "voice.m4a");
      if (/caf/i.test(contentType)) {
        await writeFile(join(dir, "voice.caf"), audio);
        await run("afconvert", ["-f", "m4af", "-d", "aac", join(dir, "voice.caf"), file], { timeout: 30_000 });
      } else {
        file = join(dir, `voice.${contentType.split("/")[1]?.replace(/^x-/, "") || "m4a"}`);
        await writeFile(file, audio);
      }
      const form = new FormData();
      form.append("file", new Blob([await readFile(file)]), file.split("/").at(-1)!);
      form.append("model", model);
      form.append("prompt", HINT);
      const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
        signal: AbortSignal.timeout(60_000),
      });
      if (!res.ok) throw new Error(`transcription failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
      return ((await res.json()) as { text?: string }).text?.trim() || undefined;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
