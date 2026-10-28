// A discussion: ChatGPT and Claude take turns on a topic, relayed by Relay, until both agree
// or the rounds run out. Each gets a different job so they don't just agree with each other,
// and each turn ends with an explicit stance. @grok's X findings, if any, are shared evidence.
import type { Phone } from "./phone/phone.ts";

export type SpeakerName = "chatgpt" | "claude";

export interface Speaker {
  /** One turn: `system` sets the role, `prompt` holds the topic and the conversation so far. */
  say(system: string, prompt: string): Promise<string>;
}

export type Turn = { speaker: SpeakerName; text: string; agrees: boolean };

export type DiscussionResult = { turns: Turn[]; outcome: string; agreed: boolean; stopped: boolean };

const LABEL: Record<SpeakerName, string> = { chatgpt: "🤖 ChatGPT", claude: "🧠 Claude" };
const OTHER: Record<SpeakerName, SpeakerName> = { chatgpt: "claude", claude: "chatgpt" };

const ROLE: Record<SpeakerName, string> = {
  chatgpt: "Make the strongest case for the answer you believe is right, and refine it as you learn.",
  claude: "Be a rigorous challenger: test the other's claims, name what they missed, and propose a better answer.",
};

/** Words that ask for a discussion rather than a build. */
const DISCUSS = /\b(debate|discuss|discussion|argue|talk (it )?(over|through)|hash (it )?out|resolve|resolution|come to (an )?agreement|agree on|weigh in|go back and forth)\b/i;

/** A brief that tags both @chatgpt and @claude and asks them to talk it over. */
export function isDiscussion(text: string) {
  return /(^|[^\w.])@chatgpt\b/i.test(text) && /(^|[^\w.])@claude\b/i.test(text) && DISCUSS.test(text);
}

/** Splits a turn into what to show and whether the speaker now agrees. */
export function readTurn(raw: string): { text: string; agrees: boolean } {
  const match = raw.match(/\n?\s*STANCE:\s*(AGREE|DISAGREE)\s*\.?\s*$/i);
  const text = (match ? raw.slice(0, match.index) : raw).trim();
  return { text, agrees: match?.[1].toUpperCase() === "AGREE" };
}

export function turnPrompt(topic: string, evidence: string | undefined, turns: Turn[], notes: string[], me: SpeakerName) {
  const so_far = turns.length ? turns.map((t) => `${t.speaker === "chatgpt" ? "ChatGPT" : "Claude"}: ${t.text}`).join("\n\n") : "(you go first)";
  return `Topic from the user: ${topic}
${evidence ? `\nEvidence from @grok's search of X (cite it where it helps):\n${evidence}\n` : ""}${notes.length ? `\nNotes the user added during the discussion (take them into account):\n${notes.map((n) => `- ${n}`).join("\n")}\n` : ""}
The discussion so far:
${so_far}

Your turn${turns.length ? `: respond to ${me === "chatgpt" ? "Claude" : "ChatGPT"}'s last point directly` : ""}.
Rules: under 110 words, plain text, no headings. Give a reason or evidence for each claim.
End with one final line, exactly "STANCE: AGREE" if you now agree with the other's latest position overall, otherwise "STANCE: DISAGREE".`;
}

export function systemPrompt(me: SpeakerName) {
  const name = me === "chatgpt" ? "ChatGPT" : "Claude";
  const other = me === "chatgpt" ? "Claude" : "ChatGPT";
  return `You are ${name}, in a short discussion with ${other}, relayed by text message to the user who asked for it. ${ROLE[me]} Agree only when you're actually persuaded.`;
}

export type Outcome = { agreed: string[]; differ: string[]; recommendation: string[] };

/** Reads the summary JSON; falls back to treating plain text as one recommendation. */
export function parseOutcome(raw: string): Outcome {
  const json = raw.match(/\{[\s\S]*\}/)?.[0];
  try {
    const o = JSON.parse(json ?? "");
    const list = (v: unknown) => (Array.isArray(v) ? v.map(String).map((s) => s.trim()).filter(Boolean) : typeof v === "string" && v.trim() ? [v.trim()] : []);
    return { agreed: list(o.agreed), differ: list(o.differ), recommendation: list(o.recommendation) };
  } catch {
    return { agreed: [], differ: [], recommendation: [raw.trim()] };
  }
}

/** The outcome as a bulleted text message (iMessage shows no Markdown, so real bullets). */
export function formatOutcome(header: string, o: Outcome) {
  const section = (title: string, items: string[]) => (items.length ? [title, ...items.map((i) => `• ${i}`)].join("\n") : "");
  return [header, section("✅ Agreed", o.agreed), section("↔️ Still differ", o.differ), section("👉 Recommendation", o.recommendation)]
    .filter(Boolean)
    .join("\n\n");
}

export class Discussion {
  private readonly phone: Phone;
  private readonly speakers: Record<SpeakerName, Speaker>;
  private readonly maxRounds: number;
  private readonly notes: string[] = [];
  private stopped = false;
  readonly topic: string;

  constructor(opts: { phone: Phone; speakers: Record<SpeakerName, Speaker>; topic: string; maxRounds?: number }) {
    this.phone = opts.phone;
    this.speakers = opts.speakers;
    this.topic = opts.topic;
    this.maxRounds = opts.maxRounds ?? 4;
  }

  /** Adds something the user said mid-discussion; both see it from the next turn on. */
  note(text: string) {
    this.notes.push(text);
  }

  stop() {
    this.stopped = true;
  }

  async run(evidence?: string): Promise<DiscussionResult> {
    const turns: Turn[] = [];
    let agreed = false;
    for (let i = 0; i < this.maxRounds * 2 && !this.stopped; i++) {
      const me: SpeakerName = i % 2 === 0 ? "chatgpt" : "claude";
      await this.phone.typing(true);
      const raw = await this.speakers[me].say(systemPrompt(me), turnPrompt(this.topic, evidence, turns, this.notes, me)).finally(() => void this.phone.typing(false));
      if (this.stopped) break;
      const turn = { speaker: me, ...readTurn(raw) };
      turns.push(turn);
      await this.phone.send(`${LABEL[me]}: ${turn.text}${turn.agrees ? "\n✓ agrees" : ""}`);
      // Done when both have said they agree in consecutive turns.
      const previous = turns.at(-2);
      if (turn.agrees && previous?.agrees && previous.speaker === OTHER[me]) {
        agreed = true;
        break;
      }
    }
    if (this.stopped) return { turns, outcome: "", agreed: false, stopped: true };

    await this.phone.typing(true);
    const outcome = await this.speakers.chatgpt
      .say(
        "You write neutral, plain summaries of discussions for a text message.",
        `Topic: ${this.topic}\n\nDiscussion:\n${turns.map((t) => `${t.speaker === "chatgpt" ? "ChatGPT" : "Claude"}: ${t.text}`).join("\n\n")}\n\nSummarize as JSON only: {"agreed": [...], "differ": [...], "recommendation": [...]}. Each item is one short bullet (under 18 words). 1-3 items per list. In "differ", start each item with whose view it is ("ChatGPT: ...", "Claude: ..."); leave it empty if they fully agree.`,
      )
      .finally(() => void this.phone.typing(false));
    const parsed = parseOutcome(outcome);
    const message = formatOutcome(`🤝 ${agreed ? "They agreed" : `After ${Math.ceil(turns.length / 2)} round${Math.ceil(turns.length / 2) === 1 ? "" : "s"}`}`, parsed);
    await this.phone.send(message);
    return { turns, outcome: message, agreed, stopped: false };
  }
}
