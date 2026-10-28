// iMessage through the Photon v2 API (https://api.photon.codes/v1).
// Inbound: polls received messages. Outbound: POST /messages into the owner's thread.
// The shared line pairs the owner with one agent number; the thread and agent ids are
// learned from the owner's own texts, so the owner must text the line once first.
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { InboundHandler, Phone } from "./phone.ts";

export type PhotonConfig = {
  projectId: string;
  apiKey: string;
  owner: string;
  origin?: string;
  pollMs?: number;
};

type PhotonMessage = {
  id: string;
  createdAt: string;
  parentMessageId?: string;
  sentBy?: { id?: string; kind?: string; handle?: string };
  receivedBy?: { id?: string };
  space?: { id?: string };
  content?: { type?: string; text?: string };
};

// Phone numbers compare by digits; emails compare case-insensitively.
const handleKey = (h = "") => (h.includes("@") ? h.toLowerCase() : h.replace(/\D/g, ""));

export class PhotonPhone implements Phone {
  private readonly endpoint: string;
  private readonly headers: Record<string, string>;
  private readonly seen = new Set<string>();
  private handler?: InboundHandler;
  private spaceId?: string;
  private agentId?: string;
  private since = new Date(Date.now() - 10 * 60_000).toISOString();
  private running = true;
  private loop?: Promise<void>;

  private readonly config: PhotonConfig;

  constructor(config: PhotonConfig) {
    this.config = config;
    const origin = config.origin ?? "https://api.photon.codes";
    this.endpoint = `${origin}/v1/projects/${encodeURIComponent(config.projectId)}/messages`;
    this.headers = { Authorization: `Bearer ${config.apiKey}`, Accept: "application/json" };
  }

  /** Reads recent history (without replaying it) and starts polling. */
  async start() {
    await this.poll(false);
    this.loop = (async () => {
      while (this.running) {
        await sleep(this.config.pollMs ?? 2_000);
        await this.poll(true).catch((err) => console.error("[photon]", err.message));
      }
    })();
    return { threadFound: Boolean(this.spaceId) };
  }

  onMessage(handler: InboundHandler) {
    this.handler = handler;
  }

  async send(text: string) {
    if (!this.spaceId || !this.agentId) throw new Error("No iMessage thread yet: text your Photon line once first");
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: { ...this.headers, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({
        spaceId: this.spaceId,
        senderId: this.agentId,
        content: { type: "text", format: "plain", text },
      }),
    });
    if (!res.ok) throw new Error(`send failed: HTTP ${res.status} ${await res.text()}`);
    return ((await res.json()) as { id: string }).id;
  }

  async close() {
    this.running = false;
    await this.loop;
  }

  private isOwner(m: PhotonMessage) {
    return m.sentBy?.kind === "human" && handleKey(m.sentBy.handle).endsWith(handleKey(this.config.owner));
  }

  private async poll(deliver: boolean) {
    const query = new URLSearchParams({
      createdSince: this.since,
      direction: "received",
      platform: "imessage",
      order: "asc",
      pageSize: "100",
    });
    const res = await fetch(`${this.endpoint}?${query}`, { headers: this.headers });
    if (!res.ok) throw new Error(`list messages failed: HTTP ${res.status} ${await res.text()}`);
    const { items } = (await res.json()) as { items: PhotonMessage[] };

    for (const m of items) {
      if (this.seen.has(m.id) || !this.isOwner(m)) continue;
      this.seen.add(m.id);
      // Overlap the window slightly; `seen` drops the duplicates.
      this.since = new Date(Date.parse(m.createdAt) - 2_000).toISOString();
      this.spaceId = m.space?.id ?? this.spaceId;
      this.agentId = m.receivedBy?.id ?? this.agentId;
      if (!deliver || m.content?.type !== "text" || !m.content.text) continue;
      try {
        await this.handler?.({ id: m.id, text: m.content.text, replyToId: m.parentMessageId });
      } catch (err) {
        console.error("[relay] handler failed:", err);
      }
    }
  }
}
