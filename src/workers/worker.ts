// A worker does one step of a task inside the task folder.
import type { Task, TaskStep } from "../task.ts";

export type StepInput = { step: number; worker: string; output: string; summary?: string; files: string[]; link?: string };

export type StepContext = {
  task: Task;
  step: TaskStep;
  inputs: StepInput[]; // outputs of the steps this one uses
  revision?: string; // set when re-running this step to apply a change you asked for
};

export type StepResult = {
  status: "done" | "skipped" | "failed";
  summary: string;
  files?: string[];
  link?: string; // a URL worth sending as its own message, e.g. a preview
  image?: string; // an image (relative to the task folder) to send into the thread
  sources?: string[]; // URLs the result is based on, e.g. the X posts @grok found
};

export interface Worker {
  run(ctx: StepContext): Promise<StepResult>;
}

/** Stands in for an assistant that isn't connected yet, so the rest of the plan still runs. */
export class NotConnected implements Worker {
  private readonly name: string;
  private readonly milestone: string;

  constructor(name: string, milestone: string) {
    this.name = name;
    this.milestone = milestone;
  }

  async run(): Promise<StepResult> {
    return { status: "skipped", summary: `@${this.name} isn't connected yet (coming in ${this.milestone})` };
  }
}
