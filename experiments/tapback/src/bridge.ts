// Tapback bridge: Claude Code hooks <-> your iMessage, via Photon Spectrum.
//
// Claude Code hooks POST to this daemon on 127.0.0.1. While you're "afk",
// permission prompts and "done" notices are texted to you, and your tapbacks
// and replies flow back as decisions:
//   👍 allow   👎 deny   ❤️ always allow   ❓ show details   text reply = instructions
import { createServer } from "node:http";
import { basename } from "node:path";
import { makeTransport, type Inbound } from "./transport.ts";

const PORT = Number(process.env.TAPBACK_PORT ?? 7878);
const WAIT_MS = Number(process.env.TAPBACK_WAIT_MS ?? 9 * 60_000); // under the 600s hook timeout

let away = process.env.TAPBACK_AWAY === "1";

type Pending = {
  kind: "permission" | "stop";
  label: string;
  hook: any;
  resolve: (out: object) => void;
};
const pending = new Map<string, Pending>(); // outbound message id -> waiting hook
const order: string[] = []; // pending ids, oldest first, for un-threaded text replies

const transport = await makeTransport(onInbound);

// ---------- labels: each project gets a stable colored dot ----------
const DOTS = ["🟣", "🔵", "🟢", "🟠", "🔴", "🟡", "🟤", "⚫"];
const dotFor = new Map<string, string>();
function label(hook: any) {
  const project = basename(hook.cwd ?? "claude");
  if (!dotFor.has(project)) dotFor.set(project, DOTS[dotFor.size % DOTS.length]);
  return `${dotFor.get(project)} ${project}`;
}

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s);

function describeTool(name: string, input: any): string {
  switch (name) {
    case "Bash":
      return `run:\n${clip(input.command ?? "", 400)}`;
    case "Edit":
    case "Write":
    case "MultiEdit":
    case "NotebookEdit":
      return `${name.toLowerCase()} ${input.file_path ?? input.notebook_path ?? "a file"}`;
    case "WebFetch":
      return `fetch ${input.url}`;
    default:
      return `use ${name}\n${clip(JSON.stringify(input), 300)}`;
  }
}

// ---------- hook handlers ----------
function waitFor(id: string, p: Omit<Pending, "resolve">, onTimeout: object): Promise<object> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      settle(id);
      transport.send(`⏱ ${p.label} · no answer, left it for the terminal`).catch(() => {});
      resolve(onTimeout);
    }, WAIT_MS);
    pending.set(id, {
      ...p,
      resolve: (out) => {
        clearTimeout(timer);
        resolve(out);
      },
    });
    order.push(id);
  });
}

function settle(id: string) {
  pending.delete(id);
  const i = order.indexOf(id);
  if (i >= 0) order.splice(i, 1);
}

async function onPermission(hook: any): Promise<object> {
  const l = label(hook);
  const id = await transport.send(
    `${l} wants to ${describeTool(hook.tool_name, hook.tool_input ?? {})}\n\n` +
      `👍 allow · 👎 deny · ❤️ always · ❓ details\nor reply with what to do instead`,
  );
  return waitFor(id, { kind: "permission", label: l, hook }, {});
}

async function onStop(hook: any): Promise<object> {
  const l = label(hook);
  const summary = clip((hook.last_assistant_message ?? "").trim() || "(no summary)", 700);
  const id = await transport.send(`✅ ${l} is done\n\n${summary}\n\nReply to keep it going · 👍 to wrap up`, {
    effect: "confetti",
  });
  return waitFor(id, { kind: "stop", label: l, hook }, {});
}

const permissionOut = (decision: object) => ({
  hookSpecificOutput: { hookEventName: "PermissionRequest", decision },
});

// ---------- inbound from the phone ----------
// A bare emoji (or yes/no) texted back counts the same as a tapback on the newest prompt.
const QUICK: Record<string, string> = {
  "👍": "👍", "👎": "👎", "❤️": "❤️", "❤": "❤️", "‼️": "‼️", "❓": "❓", "?": "❓", "😂": "😂",
  yes: "👍", y: "👍", ok: "👍", approve: "👍", no: "👎", n: "👎", deny: "👎", always: "❤️",
};

async function onInbound(ev: Inbound) {
  if (ev.kind === "text") {
    const quick = QUICK[ev.text.trim().toLowerCase()];
    const target = ev.replyToId ?? order.at(-1);
    if (quick && target) return onInbound({ kind: "reaction", targetId: target, emoji: quick });
    const cmd = ev.text.trim().toLowerCase();
    if (!ev.replyToId && ["afk", "away", "brb"].includes(cmd)) {
      away = true;
      await transport.send("📱 Away mode on. I'll text you when Claude needs you.", { effect: "gentle" });
      return;
    }
    if (!ev.replyToId && ["back", "here", "home"].includes(cmd)) {
      away = false;
      await transport.send("💻 Welcome back. Prompts stay in the terminal.");
      return;
    }
    if (!ev.replyToId && cmd === "status") {
      const lines = order.map((id) => `• ${pending.get(id)!.label} (${pending.get(id)!.kind})`);
      await transport.send(`${away ? "📱 away" : "💻 at desk"}\n${lines.join("\n") || "nothing waiting"}`);
      return;
    }
  }

  // A tapback or quote-reply names its message; a bare text goes to the newest prompt.
  const id = ev.kind === "reaction" ? ev.targetId : (ev.replyToId ?? order.at(-1));
  const p = id ? pending.get(id) : undefined;
  if (!id || !p) {
    if (ev.kind === "text") await transport.send("Nothing is waiting on you. Text “status”, “afk” or “back”.");
    return;
  }

  if (p.kind === "permission") {
    if (ev.kind === "text") {
      settle(id);
      p.resolve(permissionOut({ behavior: "deny", message: `The user replied from their phone: ${ev.text}` }));
      return;
    }
    switch (ev.emoji) {
      case "👍":
      case "‼️":
        settle(id);
        p.resolve(permissionOut({ behavior: "allow" }));
        return;
      case "❤️":
        settle(id);
        p.resolve(
          permissionOut({
            behavior: "allow",
            updatedPermissions: (p.hook.permission_suggestions ?? []).map((s: any) => ({
              ...s,
              destination: "session",
            })),
          }),
        );
        return;
      case "👎":
      case "😂":
        settle(id);
        p.resolve(permissionOut({ behavior: "deny", message: "The user declined this from their phone." }));
        return;
      case "❓":
        await transport.send(`${p.label} · full request:\n${clip(JSON.stringify(p.hook.tool_input, null, 2), 1500)}`);
        return;
    }
    return;
  }

  // stop: a text reply sends Claude back to work with your words; a tapback lets it finish.
  settle(id);
  if (ev.kind === "text") {
    p.resolve({ decision: "block", reason: `The user replied from their phone: ${ev.text}` });
    await transport.react(id, "👍").catch(() => {});
  } else {
    p.resolve({});
  }
}

// ---------- local HTTP endpoint for the hook script ----------
createServer(async (req, res) => {
  let body = "";
  for await (const chunk of req) body += chunk;
  const send = (out: object) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(out));
  };
  try {
    if (req.method !== "POST" || req.url !== "/hook") return send({});
    const hook = JSON.parse(body || "{}");
    if (!away) return send({}); // at the desk: stay out of the way
    if (hook.hook_event_name === "PermissionRequest") return send(await onPermission(hook));
    if (hook.hook_event_name === "Stop") return send(await onStop(hook));
    send({});
  } catch (err) {
    console.error("[tapback] hook failed:", err);
    send({}); // never wedge Claude Code; fall back to the terminal prompt
  }
}).listen(PORT, "127.0.0.1", () => {
  console.log(`[tapback] listening on 127.0.0.1:${PORT} · ${away ? "away" : "at desk"} · text “afk” to start`);
});
