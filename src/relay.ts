// Relay's brain: reads texts from the owner and answers in the same thread.
// M2: a brief with @mentions comes back as a numbered plan. Running it arrives in M3.
import { formatPlan, isBrief, type Planner } from "./plan.ts";
import type { Inbound, Phone } from "./phone/phone.ts";

export type RelayDeps = { phone: Phone; planner: Planner };

const HELP = "Tag who should do what, e.g. “@chatgpt make a hero image. @claude build a one-page site with it.”";

export function attachRelay({ phone, planner }: RelayDeps) {
  phone.onMessage(async (msg: Inbound) => {
    const text = msg.text.trim();

    if (text.toLowerCase() === "ping") {
      await phone.send("pong 🏓");
      return;
    }

    if (!isBrief(text)) {
      await phone.send(HELP);
      return;
    }

    await phone.send("🧭 Planning…");
    try {
      const plan = await planner.plan(text);
      await phone.send(formatPlan(plan));
    } catch (err) {
      console.error("[relay] planning failed:", err);
      await phone.send("I couldn't plan that one. Try rephrasing the brief?");
    }
  });
}
