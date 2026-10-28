// Relay's brain: reads texts from the owner and answers in the same thread.
// A brief becomes a plan, the plan becomes a task, and the runner works through it.
import { formatPlan, isBrief, type Planner } from "./plan.ts";
import type { Inbound, Phone } from "./phone/phone.ts";
import type { TaskRunner } from "./runner.ts";
import { createTask, formatStatus } from "./task.ts";

export type RelayDeps = { phone: Phone; planner: Planner; runner: TaskRunner; workspaceRoot: string };

const HELP = "Tag who should do what, e.g. “@chatgpt make a hero image. @claude build a one-page site with it.”";
const APPROVE = /^(ok|okay|yes|y|go|approve[d]?|looks good|lgtm|ship it|👍)[.!]*$/i;

export function attachRelay({ phone, planner, runner, workspaceRoot }: RelayDeps) {
  phone.onMessage(async (msg: Inbound) => {
    const text = msg.text.trim();
    const lower = text.toLowerCase();

    if (lower === "ping") return void (await phone.send("pong 🏓"));

    if (lower === "status") {
      return void (await phone.send(runner.active ? formatStatus(runner.active) : "Nothing running. Send a brief to start."));
    }

    if (runner.revising) {
      return void (await phone.send("Still applying your last change. I'll send the new version when it's ready."));
    }

    if (runner.waitingOnYou) {
      // No separate acknowledgements: Photon may deliver them after the next step's text.
      if (APPROVE.test(text)) return void runner.approve();
      if (runner.revise(text)) return;
      return void (await phone.send("There's nothing built to change yet. Reply “ok” to continue."));
    }

    if (!isBrief(text)) return void (await phone.send(HELP));

    if (runner.busy) {
      return void (await phone.send(`Still working on “${runner.active!.title}”. Text “status” to see where it is.`));
    }

    await phone.send("🧭 Planning…");
    try {
      const plan = await planner.plan(text);
      await phone.send(formatPlan(plan));
      if (plan.question) return;
      runner.start(await createTask(workspaceRoot, text, plan));
    } catch (err) {
      console.error("[relay] planning failed:", err);
      await phone.send("I couldn't plan that one. Try rephrasing the brief?");
    }
  });
}
