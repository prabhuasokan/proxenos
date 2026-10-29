// Runs a task's steps in order, texting progress. Pauses at a "you" step until you approve,
// and while paused turns your replies into revisions of the work you're reviewing.
import { join } from "node:path";
import type { Worker as WorkerName } from "./plan.ts";
import type { Phone } from "./phone/phone.ts";
import { saveTask, type Task, type TaskStep } from "./task.ts";
import type { StepInput, Worker } from "./workers/worker.ts";

export type Workers = Record<Exclude<WorkerName, "you">, Worker>;

const ABOUT_IMAGE = /\b(image|picture|photo|illustration|artwork|art|hero|visual|imagery)\b/i;

export class TaskRunner {
  private readonly phone: Phone;
  private readonly workers: Workers;
  active?: Task;
  lastTask?: Task;
  /** True while a requested change is being applied. */
  revising = false;
  /** Resolves when the current stretch of work finishes; tests await it. */
  settled: Promise<void> = Promise.resolve();

  constructor(phone: Phone, workers: Workers) {
    this.phone = phone;
    this.workers = workers;
  }

  get waitingOnYou(): TaskStep | undefined {
    return this.active?.steps.find((s) => s.status === "needs_you");
  }

  get busy() {
    return Boolean(this.active) && (!this.waitingOnYou || this.revising);
  }

  /** Starts a task in the background; progress goes to the phone. */
  start(task: Task) {
    this.active = task;
    this.lastTask = task;
    this.kick();
  }

  /** Marks the step waiting on you as done and carries on. */
  approve() {
    const step = this.waitingOnYou;
    if (!this.active || !step) return false;
    step.status = "done";
    step.summary = "approved";
    this.kick();
    return true;
  }

  /**
   * Applies a change you asked for while reviewing: re-runs the build step you're reviewing
   * (and the image step first, when the change is about the image), then asks for review again.
   */
  revise(request: string) {
    const task = this.active;
    const review = this.waitingOnYou;
    if (!task || !review || this.revising) return false;
    const build = this.reviewTarget(task, review);
    if (!build) return false;
    const image = build.worker === "claude" && ABOUT_IMAGE.test(request)
      ? task.steps.find((s) => s.worker === "chatgpt" && s.status === "done" && s.id < build.id && s.files?.some((f) => f.startsWith("assets/")))
      : undefined;

    this.revising = true;
    this.settled = (async () => {
      await this.phone.send(`✏️ On it: “${request}”`);
      for (const step of image ? [image, build] : [build]) {
        const revision = step === build && image ? `${request} (a new image was just made for this; use it)` : request;
        const ok = await this.runStep(task, step, revision);
        if (!ok || this.active !== task) return; // a failure was reported, or you stopped the task
      }
      build.version = (build.version ?? 1) + 1;
      await saveTask(task, `revision ${build.version}: ${request}`);
      await this.phone.send(`👀 That's v${build.version}. Reply 👍 to continue, or send more changes.`);
    })()
      .catch(async (err) => {
        console.error("[proxenos] revision failed:", err);
        await this.phone.send("⚠️ That change didn't go through. Try again, or reply “ok” to continue as is.");
      })
      .finally(() => (this.revising = false));
    return true;
  }

  /** The worker step you're reviewing right now, if any. */
  get reviewing(): TaskStep | undefined {
    const review = this.waitingOnYou;
    return this.active && review ? this.reviewTarget(this.active, review) : undefined;
  }

  /** The step a review is looking at: the nearest finished worker step it depends on, or the latest one before it. */
  private reviewTarget(task: Task, review: TaskStep): TaskStep | undefined {
    const byId = new Map(task.steps.map((s) => [s.id, s]));
    const queue = [...review.uses];
    while (queue.length) {
      const step = byId.get(queue.shift()!);
      if (!step) continue;
      if (step.worker !== "you" && step.status === "done") return step;
      queue.push(...step.uses);
    }
    return task.steps.filter((s) => s.worker !== "you" && s.status === "done" && s.id < review.id).at(-1);
  }

  /** Stops the active task; whatever was made stays in the task folder. */
  stop() {
    const task = this.active;
    if (!task) return undefined;
    for (const s of task.steps) if (s.status === "waiting" || s.status === "needs_you") s.status = "skipped";
    this.active = undefined;
    void saveTask(task, "stopped by you");
    return task;
  }

  /** Runs one worker step (optionally as a revision), records it, and texts the result. */
  private async runStep(task: Task, step: TaskStep, revision?: string): Promise<boolean> {
    if (step.worker === "you") throw new Error("runStep is for worker steps");
    step.status = "running";
    await saveTask(task, `step ${step.id} started${revision ? " (revision)" : ""}`);
    await this.phone.send(`⏳ @${step.worker}: ${revision ? `revising ${step.output}` : step.action}…`);

    await this.phone.typing(true);
    const keepTyping = setInterval(() => void this.phone.typing(true), 20_000);
    const result = await this.workers[step.worker]
      .run({ task, step, inputs: this.inputsFor(task, step), revision })
      .finally(() => {
        clearInterval(keepTyping);
        void this.phone.typing(false);
      });
    step.status = result.status === "failed" && revision ? "done" : result.status; // a failed revision keeps the last good version
    step.summary = result.status === "failed" && revision ? step.summary : result.summary;
    if (result.files) step.files = result.files;
    if (result.link) step.link = result.link;
    await saveTask(task, `step ${step.id} ${result.status}`);

    if (result.status === "failed") {
      await this.phone.send(
        revision
          ? `⚠️ The change didn't work: ${result.summary}
The previous version is still there. Try again, or reply “ok”.`
          : `⚠️ ${step.id}. ${step.action} failed: ${result.summary}
The task is stopped.`,
      );
      return false;
    }
    await this.phone.send(`${result.status === "done" ? "✅" : "⏭"} ${step.id}. ${result.summary}`);
    if (result.image) await this.phone.sendImage(join(task.dir, result.image)).catch((err) => console.error("[proxenos] image send failed:", err));
    if (result.link) await this.phone.send(result.link); // alone, so iMessage renders a link card
    return true;
  }

  private kick() {
    this.settled = this.advance().catch(async (err) => {
      console.error("[proxenos] runner failed:", err);
      await this.phone.send("⚠️ Something broke while running the task. It's stopped; send a new brief to try again.");
      this.active = undefined;
    });
  }

  private inputsFor(task: Task, step: TaskStep): StepInput[] {
    return step.uses.flatMap((id) => {
      const dep = task.steps.find((s) => s.id === id);
      return dep ? [{ step: dep.id, worker: dep.worker, output: dep.output, summary: dep.summary, files: dep.files ?? [], link: dep.link }] : [];
    });
  }

  private async advance() {
    const task = this.active;
    if (!task) return;

    for (const step of task.steps) {
      if (step.status !== "waiting") continue;

      if (step.worker === "you") {
        step.status = "needs_you";
        await saveTask(task, `step ${step.id} waiting on you`);
        await this.phone.send(`👀 Your turn: ${step.action}.\n👍 to continue · 🔁 for another take · 👎 to stop\nOr tell me what to change, by text or voice note.`);
        return;
      }

      if (!(await this.runStep(task, step))) {
        this.active = undefined;
        return;
      }
      if (this.active !== task) return; // stopped while the step was running
    }

    await saveTask(task, "finished");
    await this.phone.send(`🎉 Done: ${task.title}. Everything is in the task folder.`);
    this.active = undefined;
  }
}
