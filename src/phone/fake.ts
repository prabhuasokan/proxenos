// An in-memory phone for tests: deliver texts in, read what Proxenos sent back.
import type { Inbound, InboundHandler, Phone } from "./phone.ts";

export class FakePhone implements Phone {
  readonly sent: { id: string; text: string; image?: string }[] = [];
  typingOn = false;
  private handler?: InboundHandler;
  private next = 0;

  async send(text: string) {
    const id = `out-${++this.next}`;
    this.sent.push({ id, text });
    return id;
  }

  async sendImage(path: string, caption = "") {
    const id = `out-${++this.next}`;
    this.sent.push({ id, text: caption, image: path });
    return id;
  }

  async typing(on: boolean) {
    this.typingOn = on;
  }

  onMessage(handler: InboundHandler) {
    this.handler = handler;
  }

  /** Simulates the owner texting Proxenos; resolves once the handler has finished. */
  async deliver(text: string, opts: { replyToId?: string; voice?: boolean } = {}) {
    const msg: Inbound = { id: `in-${++this.next}`, text, ...opts };
    await this.handler?.(msg);
    return msg.id;
  }

  get last() {
    return this.sent.at(-1)?.text;
  }

  async close() {}
}
