import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deployError, projectName, publicUrl, type Deployer } from "../src/deploy/vercel.ts";
import type { Task } from "../src/task.ts";
import { ClaudeCodeWorker, fixAssetRefs, syncAssets } from "../src/workers/claude.ts";
import { readFile } from "node:fs/promises";

async function taskWithSite(withSite: boolean): Promise<Task> {
  const dir = await mkdtemp(join(tmpdir(), "proxenos-claude-"));
  if (withSite) {
    await mkdir(join(dir, "site"));
    await writeFile(join(dir, "site/index.html"), "<h1>hi</h1>");
  }
  return { id: "t", title: "Corgi Cafe Agent Night", brief: "b", createdAt: "", dir, steps: [], history: [] };
}

const publishStep = { id: 4, worker: "claude" as const, action: "publish site to web", output: "live site", uses: [3], status: "running" as const };

test("the publish step deploys the site to the task's own project", async () => {
  const calls: string[][] = [];
  const deployer: Deployer = { deploy: async (dir, project) => (calls.push([dir, project]), "https://corgi-cafe-agent-night.vercel.app") };
  const task = await taskWithSite(true);
  const result = await new ClaudeCodeWorker({ deployer }).run({ task, step: publishStep, inputs: [] });
  assert.equal(result.status, "done");
  assert.equal(result.link, "https://corgi-cafe-agent-night.vercel.app");
  assert.deepEqual(calls, [[join(task.dir, "site"), "Corgi Cafe Agent Night"]]);
});

test("publishing without a site fails, and without a token is skipped", async () => {
  const deployer: Deployer = { deploy: async () => "https://x.vercel.app" };
  const noSite = await new ClaudeCodeWorker({ deployer }).run({ task: await taskWithSite(false), step: publishStep, inputs: [] });
  assert.equal(noSite.status, "failed");
  const noToken = await new ClaudeCodeWorker().run({ task: await taskWithSite(true), step: publishStep, inputs: [] });
  assert.equal(noToken.status, "skipped");
});

test("project names are Vercel-safe", () => {
  assert.equal(projectName("Corgi Cafe: Agent Night preview!"), "corgi-cafe-agent-night-preview");
  assert.equal(projectName("***"), "proxenos-site");
});

test("the public URL is read from both shapes of Vercel's JSON", () => {
  const bare = { url: "https://x-abc123-team.vercel.app", productionUrl: "https://x.vercel.app", readyState: "READY" };
  assert.equal(publicUrl(JSON.stringify(bare)), "https://x.vercel.app");
  assert.equal(publicUrl(JSON.stringify({ status: "ok", deployment: bare })), "https://x.vercel.app");
  assert.throws(() => publicUrl(JSON.stringify({ ...bare, readyState: "BLOCKED" })), /deployment state BLOCKED/);
});

test("images reach the deployed folder and pages point at them", async () => {
  const task = await taskWithSite(true);
  await mkdir(join(task.dir, "assets"));
  await writeFile(join(task.dir, "assets/hero.png"), "png");
  await writeFile(join(task.dir, "site/index.html"), '<img src="../assets/hero.png"><div style="background:url(../../assets/hero.png)">');
  assert.deepEqual(await syncAssets(task.dir), ["site/assets/hero.png"]);
  await fixAssetRefs(task.dir);
  assert.equal(await readFile(join(task.dir, "site/assets/hero.png"), "utf8"), "png");
  assert.equal(await readFile(join(task.dir, "site/index.html"), "utf8"), '<img src="assets/hero.png"><div style="background:url(assets/hero.png)">');
});

test("deploy errors are short and never contain the token", () => {
  const token = "vcp_secret123";
  const failed = { killed: false, stderr: `Retrieving project…\nError: blocked for vcp_secret123`, message: `Command failed: npx vercel deploy --token ${token}` };
  assert.equal(deployError(failed, token), "vercel deploy failed: Error: blocked for [token]");
  assert.equal(deployError({ killed: true, message: `npx vercel --token ${token}` }, token), "vercel deploy failed: Vercel took too long and the deploy was stopped");
});
