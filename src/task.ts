// The task record: one folder per brief holding the brief, every step's status and
// outputs, and the files workers make. Workers all build on the same folder.
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Plan, Step } from "./plan.ts";

export type StepStatus = "waiting" | "running" | "done" | "needs_you" | "skipped" | "failed";

export type TaskStep = Step & {
  status: StepStatus;
  summary?: string; // what the worker reported
  files?: string[]; // paths relative to the task folder
  link?: string; // preview or live URL
  version?: number; // bumped by each revision during review
};

export type Task = {
  id: string;
  title: string;
  brief: string;
  createdAt: string;
  dir: string;
  steps: TaskStep[];
  history: { at: string; event: string }[];
};

const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32) || "task";

export async function createTask(root: string, brief: string, plan: Plan, now = new Date()): Promise<Task> {
  const stamp = now.toISOString().slice(0, 16).replace(/[-:T]/g, "");
  const id = `${stamp}-${slug(plan.title)}`;
  const dir = join(root, id);
  await mkdir(join(dir, "assets"), { recursive: true });
  await writeFile(join(dir, "brief.md"), `# ${plan.title}\n\n${brief}\n`);
  const task: Task = {
    id,
    title: plan.title,
    brief,
    createdAt: now.toISOString(),
    dir,
    steps: plan.steps.map((s) => ({ ...s, status: "waiting" })),
    history: [],
  };
  await saveTask(task, "created");
  return task;
}

export async function saveTask(task: Task, event?: string) {
  if (event) task.history.push({ at: new Date().toISOString(), event });
  const { dir, ...record } = task;
  await writeFile(join(dir, "task.json"), JSON.stringify(record, null, 2) + "\n");
}

const ICON: Record<StepStatus, string> = {
  waiting: "◻️",
  running: "⏳",
  done: "✅",
  needs_you: "👀",
  skipped: "⏭",
  failed: "⚠️",
};

/** The task as Proxenos texts it when you ask for "status". */
export function formatStatus(task: Task) {
  const lines = task.steps.map((s) => `${ICON[s.status]} ${s.id}. ${s.action}`);
  return [`📋 ${task.title}`, ...lines].join("\n");
}
