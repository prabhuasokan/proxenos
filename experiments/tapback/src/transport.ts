// The "phone" side. Real mode talks iMessage through the Photon v2 API;
// fake mode (TAPBACK_FAKE=1) prints texts and takes tapbacks over HTTP, for testing.
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export type Inbound =
  | { kind: "reaction"; targetId: string; emoji: string }
  | { kind: "text"; text: string; replyToId?: string };

export type Effect = "confetti" | "gentle" | "slam";

export interface Transport {
  send(text: string, opts?: { effect?: Effect }): Promise<string>; // resolves to the message id
  react(messageId: string, emoji: string): Promise<void>;
}

export async function makeTransport(onInbound: (ev: Inbound) => void | Promise<void>): Promise<Transport> {
  return process.env.TAPBACK_FAKE === "1" ? fakeTransport(onInbound) : photonTransport(onInbound);
}

async function photonTransport(onInbound: (ev: Inbound) => void | Promise<void>): Promise<Transport> {
  const { PROJECT_ID: project, PROJECT_SECRET: key, TAPBACK_PHONE: owner } = process.env;
  if (!project || !key || !owner) {
    throw new Error("Set PROJECT_ID, PROJECT_SECRET (your pho_sk_ API key) and TAPBACK_PHONE in .env");
  }
  const origin = process.env.PHOTON_API_ORIGIN ?? "https://api.photon.codes";
  const endpoint = `${origin}/v1/projects/${encodeURIComponent(project)}/messages`;
  const headers = { Authorization: `Bearer ${key}`, Accept: "application/json" };
  const digits = (h = "") => (h.includes("@") ? h.toLowerCase() : h.replace(/\D/g, ""));
  const isOwner = (m: any) => m.sentBy?.kind === "human" && digits(m.sentBy?.handle).endsWith(digits(owner));

  // The shared line pairs you with one agent number; we learn the space and agent ids from your texts.
  let space: string | undefined;
  let agent: string | undefined;
  const seen = new Set<string>();
  let since = new Date(Date.now() - 10 * 60_000).toISOString();
  let primed = false; // skip replaying old messages on startup

  async function poll() {
    const q = new URLSearchParams({ createdSince: since, direction: "received", platform: "imessage", order: "asc", pageSize: "100" });
    const res = await fetch(`${endpoint}?${q}`, { headers });
    if (!res.ok) throw new Error(`list messages: HTTP ${res.status} ${await res.text()}`);
    const page = (await res.json()) as { items: any[] };
    for (const m of page.items) {
      if (seen.has(m.id) || !isOwner(m)) continue;
      seen.add(m.id);
      since = new Date(Date.parse(m.createdAt) - 2_000).toISOString();
      space = m.space?.id ?? space;
      agent = m.receivedBy?.id ?? agent;
      if (!primed) continue;
      if (process.env.TAPBACK_DEBUG) console.log("[tapback] inbound", JSON.stringify(m.content), m.parentMessageId ?? "");
      const c = m.content ?? {};
      try {
        if (c.type === "reaction" && c.action !== "remove" && m.parentMessageId)
          await onInbound({ kind: "reaction", targetId: m.parentMessageId, emoji: c.reaction });
        else if (c.type === "text")
          await onInbound({ kind: "text", text: c.text, replyToId: m.parentMessageId });
      } catch (err) {
        console.error("[tapback] inbound failed:", err);
      }
    }
    if (!primed) {
      primed = true;
      console.log(space ? "[tapback] found your iMessage thread" : "[tapback] text your Photon line once (e.g. “afk”) so I can find your thread");
    }
  }

  (async () => {
    for (;;) {
      await poll().catch((err) => console.error("[tapback]", err.message));
      await sleep(2_000);
    }
  })();
  while (!primed) await sleep(100);

  async function post(content: object, parentMessageId?: string): Promise<string> {
    if (!space || !agent) throw new Error("No iMessage thread yet: text your Photon line first");
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      body: JSON.stringify({ spaceId: space, senderId: agent, content, ...(parentMessageId && { parentMessageId }) }),
    });
    if (!res.ok) throw new Error(`send: HTTP ${res.status} ${await res.text()}`);
    const sent = (await res.json()) as { id: string };
    return sent.id;
  }

  return {
    // Photon v2 has no message effects yet, so opts.effect is ignored here.
    send: (text) => post({ type: "text", format: "plain", text }),
    async react(id, emoji) {
      await post({ type: "reaction", reaction: emoji, action: "add" }, id);
    },
  };
}

function fakeTransport(onInbound: (ev: Inbound) => void | Promise<void>): Transport {
  const port = Number(process.env.TAPBACK_PORT ?? 7878) + 1;
  // POST /phone {"emoji":"👍","to":"<id>"} or {"text":"…","to?":"<id>"}
  createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const ev = JSON.parse(body || "{}");
    await onInbound(
      ev.emoji ? { kind: "reaction", targetId: ev.to, emoji: ev.emoji } : { kind: "text", text: ev.text, replyToId: ev.to },
    );
    res.end("ok\n");
  }).listen(port, "127.0.0.1", () => console.log(`[fake phone] tap back via POST 127.0.0.1:${port}`));

  return {
    async send(text, opts) {
      const id = randomUUID().slice(0, 8);
      console.log(`\n📱 [${id}]${opts?.effect ? ` (${opts.effect})` : ""}\n${text}\n`);
      return id;
    },
    async react(id, emoji) {
      console.log(`📱 reacted ${emoji} to [${id}]`);
    },
  };
}
