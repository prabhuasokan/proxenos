import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Task, TaskStep } from "../src/task.ts";
import { GrokWorker, intentLink, plainText, readResponse, xHandles } from "../src/workers/grok.ts";
import type { StepInput } from "../src/workers/worker.ts";

async function fakeXai(answer: { text: string; urls?: string[] }) {
  const requests: any[] = [];
  const server = createServer(async (req, res) => {
    let raw = "";
    for await (const chunk of req) raw += chunk;
    requests.push(JSON.parse(raw));
    const content = [{ type: "output_text", text: answer.text, annotations: (answer.urls ?? []).map((url) => ({ type: "url_citation", url })) }];
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ output: [{ type: "custom_tool_call" }, { type: "message", content }] }));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests, close: () => server.close() };
}

async function task(brief: string): Promise<Task> {
  return { id: "t", title: "Agent night", brief, createdAt: "", dir: await mkdtemp(join(tmpdir(), "proxenos-grok-")), steps: [], history: [] };
}
const step = (action: string): TaskStep => ({ id: 1, worker: "grok", action, output: "findings", uses: [], status: "running" });

test("xHandles keeps X accounts, drops assistant tags, and adds yours for 'my posts'", () => {
  assert.deepEqual(xHandles("@grok find the latest post from @photonHQ, then @claude"), ["photonHQ"]);
  assert.deepEqual(xHandles("@grok find my posts about agents", "@prabhu"), ["prabhu"]);
  assert.deepEqual(xHandles("email me at a@photon.codes"), []);
});

test("readResponse collects the answer and cited URLs", () => {
  const out = readResponse({
    output: [{ type: "message", content: [{ type: "output_text", text: "Found it", annotations: [{ type: "url_citation", url: "https://x.com/a/status/1" }] }] }],
    citations: ["https://x.com/a/status/1", "https://x.com/b/status/2"],
  });
  assert.deepEqual(out, { text: "Found it", urls: ["https://x.com/a/status/1", "https://x.com/b/status/2"] });
});

test("a search step targets the named account and links the post it found", async () => {
  const api = await fakeXai({ text: "@photonHQ posted about pitch night yesterday.", urls: ["https://x.ai/docs", "https://x.com/photonHQ/status/123"] });
  const t = await task("@grok find the latest post from @photonHQ");
  const result = await new GrokWorker({ apiKey: "k", baseUrl: api.baseUrl }).run({ task: t, step: step("find latest @photonHQ post"), inputs: [] });
  api.close();
  assert.equal(result.status, "done");
  assert.equal(result.link, "https://x.com/photonHQ/status/123");
  assert.match(result.summary, /^🔎 @photonHQ posted/);
  const tool = api.requests[0].tools[0];
  assert.equal(tool.type, "x_search");
  assert.deepEqual(tool.allowed_x_handles, ["photonHQ"]);
  assert.equal(tool.enable_image_understanding, true);
  assert.match(await readFile(join(t.dir, "x-research.md"), "utf8"), /status\/123/);
});

test("a post step drafts with the live link and returns a one-tap X link", async () => {
  const api = await fakeXai({ text: "“Built with 3 AIs from one text 🐶 https://agent-night.vercel.app”" });
  const inputs: StepInput[] = [
    { step: 2, worker: "claude", output: "site", summary: "built", files: [], link: "https://agent-night-preview.vercel.app?v=1" },
    { step: 4, worker: "claude", output: "live site", summary: "live", files: [], link: "https://agent-night.vercel.app" },
  ];
  const result = await new GrokWorker({ apiKey: "k", baseUrl: api.baseUrl }).run({ task: await task("launch it"), step: step("write the launch post"), inputs });
  api.close();
  assert.equal(result.status, "done");
  assert.match(api.requests[0].input[0].content, /Include this link at the end: https:\/\/agent-night\.vercel\.app\n/);
  assert.equal(api.requests[0].tools.length, 0, "drafting doesn't search");
  assert.equal(result.link, intentLink("Built with 3 AIs from one text 🐶 https://agent-night.vercel.app"));
  assert.ok(result.link!.startsWith("https://x.com/intent/post?text=Built%20with"));
});

test("plainText strips citation markers and Markdown for iMessage", () => {
  assert.equal(plainText("Latest from **@PhotonHQ**: see you tomorrow [[1]](https://x.com/PhotonHQ/status/1)"), "Latest from @PhotonHQ: see you tomorrow");
  assert.equal(plainText("Read [the post](https://x.com/a/status/2) now"), "Read the post now");
});
