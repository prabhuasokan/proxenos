// Relay's brain. For now (M1) it answers ping and acknowledges everything else;
// the coordinator arrives in M2.
import type { Inbound, Phone } from "./phone/phone.ts";

export function attachRelay(phone: Phone) {
  phone.onMessage(async (msg: Inbound) => {
    const text = msg.text.trim();
    if (text.toLowerCase() === "ping") {
      await phone.send("pong 🏓");
      return;
    }
    await phone.send(`Got it: “${text}”. I can't coordinate tasks yet, but I'm listening.`);
  });
}
