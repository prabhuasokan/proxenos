// iMessage through the Photon v2 API (https://api.photon.codes/v1).
// Inbound: polls received messages. Outbound: POST /messages into the owner's thread.
// The shared line pairs the owner with one agent number; the thread and agent ids are
// learned from the owner's own texts, so the owner must text the line once first.
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Transcribe } from "../voice.ts";
import type { InboundHandler, Phone } from "./phone.ts";

export type PhotonConfig = {
  projectId: string;
  apiKey: string;
  owner: string;
  origin?: string;
  pollMs?: number;
  /** Used when a voice note arrives without Apple's transcript. */
  transcribe?: Transcribe;
};

type PhotonMessage = {
  id: string;
  createdAt: string;
  parentMessageId?: string;
  sentBy?: { id?: string; kind?: string; handle?: string };
  receivedBy?: { id?: string };
  space?: { id?: string };
  content?: { type?: string; text?: string; attachmentId?: string; metadata?: { voice?: { transcript?: string } } };
};

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" };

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

  send(text: string) {
    return this.post({ type: "text", format: "plain", text });
  }

  /** Uploads the file as a Photon attachment, then sends it into the thread. */
  async sendImage(path: string, caption?: string) {
    const bytes = await readFile(path);
    const contentType = MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
    // multipart/related with exactly two parts: the JSON description, then the file bytes.
    const boundary = `proxenos-${randomUUID()}`;
    const meta = JSON.stringify({ contentType, sizeBytes: bytes.length, filename: basename(path) });
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Type: application/json\r\n\r\n${meta}\r\n--${boundary}\r\nContent-Type: ${contentType}\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await fetch(this.endpoint.replace(/\/messages$/, "/attachments"), {
      method: "POST",
      headers: { ...this.headers, "Content-Type": `multipart/related; boundary=${boundary}`, "Idempotency-Key": randomUUID() },
      body,
    });
    if (!res.ok) throw new Error(`attachment upload failed: HTTP ${res.status} ${await res.text()}`);
    const attachment = (await res.json()) as { id: string };
    return this.post({ type: "attachment", attachmentId: attachment.id, ...(caption && { metadata: { caption } }) });
  }

  // Shared lines accept typing updates on the space endpoint (not as a message, and tapbacks not at all).
  async typing(on: boolean) {
    if (!this.spaceId || !this.agentId) return;
    const url = this.endpoint.replace(/\/messages$/, `/spaces/${encodeURIComponent(this.spaceId)}/typing`);
    await fetch(url, {
      method: "POST",
      headers: { ...this.headers, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ senderId: this.agentId, typing: on }),
    }).catch((err) => console.error("[photon] typing failed:", err.message));
  }

  private async post(content: object) {
    if (!this.spaceId || !this.agentId) throw new Error("No iMessage thread yet: text your Photon line once first");
    const res = await fetch(this.endpoint, {
      method: "POST",
      headers: { ...this.headers, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ spaceId: this.spaceId, senderId: this.agentId, content }),
    });
    if (!res.ok) throw new Error(`send failed: HTTP ${res.status} ${await res.text()}`);
    return ((await res.json()) as { id: string }).id;
  }

  async close() {
    this.running = false;
    await this.loop;
  }

  /** Apple's transcript when there is one; otherwise downloads the audio and transcribes it. */
  private async voiceText(m: PhotonMessage): Promise<string | undefined> {
    const transcript = m.content?.metadata?.voice?.transcript;
    if (transcript?.trim()) return transcript;
    const id = m.content?.attachmentId;
    if (!id || !this.config.transcribe) {
      await this.send("🎙 I got a voice note but couldn't read it. Could you type that?").catch(() => {});
      return undefined;
    }
    try {
      const res = await fetch(this.endpoint.replace(/\/messages$/, `/attachments/${encodeURIComponent(id)}/content`), { headers: this.headers });
      if (!res.ok) throw new Error(`download failed: HTTP ${res.status}`);
      const audio = Buffer.from(await res.arrayBuffer());
      return await this.config.transcribe(audio, res.headers.get("content-type") ?? "audio/x-caf");
    } catch (err) {
      console.error("[photon] voice note failed:", err);
      await this.send("🎙 I couldn't make out that voice note. Could you type it?").catch(() => {});
      return undefined;
    }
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
      if (!deliver) continue;
      // Voice notes arrive with Apple's transcript, so they work just like typed texts.
      const voice = m.content?.type === "voice";
      const text = voice ? await this.voiceText(m) : m.content?.type === "text" ? m.content.text : undefined;
      if (!text?.trim()) continue;
      try {
        await this.handler?.({ id: m.id, text, replyToId: m.parentMessageId, voice });
      } catch (err) {
        console.error("[proxenos] handler failed:", err);
      }
    }
  }
}
