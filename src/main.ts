// Starts Proxenos on your real iMessage line.
import { resolve } from "node:path";
import { PhotonPhone } from "./phone/photon.ts";
import { ClaudePlanner } from "./planner/claude.ts";
import { attachProxenos } from "./proxenos.ts";
import { ClaudeSpeaker, OpenAISpeaker } from "./speakers.ts";
import { openAITranscriber } from "./voice.ts";
import { TaskRunner } from "./runner.ts";
import { VercelDeployer } from "./deploy/vercel.ts";
import { ChatGPTWorker } from "./workers/chatgpt.ts";
import { ClaudeCodeWorker } from "./workers/claude.ts";
import { GrokWorker } from "./workers/grok.ts";
import { NotConnected } from "./workers/worker.ts";

const required = (name: string) => {
  const value = process.env[name];
  if (!value) throw new Error(`Missing ${name} in .env (see .env.example)`);
  return value;
};

const phone = new PhotonPhone({
  projectId: required("PHOTON_PROJECT_ID"),
  apiKey: required("PHOTON_API_KEY"),
  owner: required("OWNER_PHONE"),
  transcribe: process.env.OPENAI_API_KEY ? openAITranscriber(process.env.OPENAI_API_KEY) : undefined,
});
const grok = process.env.XAI_API_KEY
  ? new GrokWorker({ apiKey: process.env.XAI_API_KEY, ownerHandle: process.env.OWNER_X_HANDLE })
  : new NotConnected("grok", "M8");
const runner = new TaskRunner(phone, {
  claude: new ClaudeCodeWorker({ deployer: process.env.VERCEL_TOKEN ? new VercelDeployer(process.env.VERCEL_TOKEN) : undefined }),
  chatgpt: process.env.OPENAI_API_KEY ? new ChatGPTWorker({ apiKey: process.env.OPENAI_API_KEY }) : new NotConnected("chatgpt", "M6"),
  grok,
});
const workspaceRoot = resolve(process.env.PROXENOS_WORKSPACES ?? "workspaces");
// Discussions need both voices: ChatGPT through the OpenAI key, Claude through Claude Code.
const discuss = process.env.OPENAI_API_KEY
  ? { speakers: { chatgpt: new OpenAISpeaker(process.env.OPENAI_API_KEY), claude: new ClaudeSpeaker() }, researcher: grok }
  : undefined;
attachProxenos({ phone, planner: new ClaudePlanner(), runner, workspaceRoot, discuss });

const { threadFound } = await phone.start();
console.log(
  threadFound
    ? "[proxenos] listening on iMessage. Text “ping” to try it."
    : "[proxenos] listening. Text your Photon line once so Proxenos can find your thread.",
);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.on(signal, async () => {
    await phone.close();
    process.exit(0);
  });
}
