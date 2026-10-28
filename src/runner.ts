// Runs a task's steps in order, texting progress. Pauses at a "you" step until you approve.
import { join } from "node:path";
import type { Worker as WorkerName } from "./plan.ts";
import type { Phone } from "./phone/phone.ts";
import { saveTask, type Task, type TaskStep } from "./task.ts";
import type { StepInput, Worker } from "./workers/worker.ts";

export type Workers = Record<Exclude<WorkerName, "you">, Worker>;

export class TaskRunner {
  private readonly phone: Phone;
  private readonly workers: Workers;
  active?: Task;
  lastTask?: Task;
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
    return Boolean(this.active) && !this.waitingOnYou;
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

  private kick() {
    this.settled = this.advance().catch(async (err) => {
      console.error("[relay] runner failed:", err);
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
        await this.phone.send(`👀 Your turn: ${step.action}.\nReply “ok” to continue.`);
        return;
      }

      step.status = "running";
      await saveTask(task, `step ${step.id} started`);
      await this.phone.send(`⏳ @${step.worker}: ${step.action}…`);

      const result = await this.workers[step.worker].run({ task, step, inputs: this.inputsFor(task, step) });
      step.status = result.status;
      step.summary = result.summary;
      step.files = result.files;
      step.link = result.link;
      await saveTask(task, `step ${step.id} ${result.status}`);

      if (result.status === "failed") {
        await this.phone.send(`⚠️ ${step.id}. ${step.action} failed: ${result.summary}\nThe task is stopped.`);
        this.active = undefined;
        return;
      }
      await this.phone.send(`${result.status === "done" ? "✅" : "⏭"} ${step.id}. ${result.summary}`);
      if (result.image) await this.phone.sendImage(join(task.dir, result.image)).catch((err) => console.error("[relay] image send failed:", err));
      if (result.link) await this.phone.send(result.link); // alone, so iMessage renders a link card
    }

    await saveTask(task, "finished");
    await this.phone.send(`🎉 Done: ${task.title}. Everything is in the task folder.`);
    this.active = undefined;
  }
}
