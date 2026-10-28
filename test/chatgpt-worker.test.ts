import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Task, TaskStep } from "../src/task.ts";
import { ChatGPTWorker } from "../src/workers/chatgpt.ts";

// A stand-in for api.openai.com that records requests and returns canned answers.
async function fakeOpenAI(reply: (path: string) => { status?: number; body: object }) {
  const requests: { path: string; body: any }[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push({ path: req.url!, body: JSON.parse(raw) });
    const { status = 200, body } = reply(req.url!);
    res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  return { baseUrl, requests, close: () => server.close() };
}

async function task(): Promise<Task> {
  const dir = await mkdtemp(join(tmpdir(), "proxenos-gpt-"));
  return { id: "t", title: "Agent night", brief: "@chatgpt make a hero image", createdAt: "", dir, steps: [], history: [] };
}
const step = (action: string, output: string): TaskStep => ({ id: 1, worker: "chatgpt", action, output, uses: [], status: "running" });

test("an image step saves the PNG into assets and hands it on", async () => {
  const png = Buffer.from("fake-png-bytes");
  const api = await fakeOpenAI(() => ({ body: { data: [{ b64_json: png.toString("base64") }] } }));
  const t = await task();
  const result = await new ChatGPTWorker({ apiKey: "k", baseUrl: api.baseUrl, imageModel: "img-model" }).run({ task: t, step: step("make a hero image", "hero image"), inputs: [] });
  api.close();
  assert.equal(result.status, "done");
  assert.equal(result.image, "assets/hero-image.png");
  assert.deepEqual(await readFile(join(t.dir, "assets/hero-image.png")), png);
  assert.equal(api.requests[0].path, "/v1/images/generations");
  assert.equal(api.requests[0].body.model, "img-model");
  assert.match(api.requests[0].body.prompt, /Do not draw any words/);
});

test("a writing step saves Markdown and summarises it", async () => {
  const api = await fakeOpenAI(() => ({ body: { choices: [{ message: { content: "# Concept\nA cozy night of demos." } }] } }));
  const t = await task();
  const result = await new ChatGPTWorker({ apiKey: "k", baseUrl: api.baseUrl }).run({ task: t, step: step("develop the concept", "concept"), inputs: [] });
  api.close();
  assert.equal(result.status, "done");
  assert.equal(await readFile(join(t.dir, "concept.md"), "utf8"), "# Concept\nA cozy night of demos.");
  assert.match(result.summary, /concept\.md: Concept/);
});

test("OpenAI errors come back as a failed step with OpenAI's message", async () => {
  const api = await fakeOpenAI(() => ({ status: 403, body: { error: { message: "Your organization must be verified" } } }));
  const result = await new ChatGPTWorker({ apiKey: "k", baseUrl: api.baseUrl }).run({ task: await task(), step: step("make a hero image", "hero image"), inputs: [] });
  api.close();
  assert.equal(result.status, "failed");
  assert.match(result.summary, /403: Your organization must be verified/);
});
