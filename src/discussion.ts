// A discussion: ChatGPT and Claude work out a topic together, relayed by Proxenos, until they
// converge on a shared answer or the rounds run out. They play complementary roles (one builds,
// one deepens) so each turn adds knowledge instead of scoring points. @grok's X findings, with
// their post links, are shared evidence; Proxenos links any X account a turn mentions.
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
  chatgpt: "Your role is the builder: propose concrete answers and extend the shared answer with new facts, examples and mechanisms.",
  claude: "Your role is the deepener: fill in what's missing, test ideas by asking what would need to be true, and connect the points into a better shared answer.",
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

export function turnPrompt(topic: string, evidence: string | undefined, turns: Turn[], notes: string[], me: SpeakerName, sources: string[] = []) {
  const other = me === "chatgpt" ? "Claude" : "ChatGPT";
  const so_far = turns.length ? turns.map((t) => `${t.speaker === "chatgpt" ? "ChatGPT" : "Claude"}: ${t.text}`).join("\n\n") : "(you go first)";
  return `Topic from the user: ${topic}
${evidence ? `\nEvidence from @grok's search of X:\n${evidence}\n` : ""}${sources.length ? `\nX posts behind that evidence:\n${sources.map((s) => `- ${s}`).join("\n")}\n` : ""}${notes.length ? `\nNotes the user added during the discussion (take them into account):\n${notes.map((n) => `- ${n}`).join("\n")}\n` : ""}
The discussion so far:
${so_far}

Your turn. ${turns.length ? `Build on ${other}'s last point:` : "Open the discussion:"}
${turns.length ? `1. Start with what's valuable or true in ${other}'s point, in a few words.\n2. Add one new piece of knowledge: a fact, an example, a mechanism or a missing angle.\n3. Say how it changes or sharpens the shared answer, or ask the one question that would settle what's still open.` : "1. Give your best initial answer and the main reasons for it.\n2. Name the one thing you're least sure about, so you can work it out together."}
Rules: under 110 words, plain text, no headings. Be generous and specific. Never call the other wrong or say they moved the goalposts; if you see it differently, say what evidence would settle it. When you mention an X post or account, name the account with its @handle.
End with one final line, exactly "STANCE: AGREE" if you two have now converged on a shared answer, otherwise "STANCE: DISAGREE".`;
}

export function systemPrompt(me: SpeakerName) {
  const name = me === "chatgpt" ? "ChatGPT" : "Claude";
  const other = me === "chatgpt" ? "Claude" : "ChatGPT";
  return `You are ${name}, working through a question together with ${other}. The user who asked will read your turns by text message. ${ROLE[me]} You're collaborators discovering the best answer, not opponents: build on each other, and converge once you've genuinely found a good shared answer.`;
}

/** The X handle in a post URL: https://x.com/usebland/status/1 → "usebland". */
const handleOf = (url: string) => url.match(/^https:\/\/(?:x|twitter)\.com\/([^/]+)\/status\//)?.[1];

/**
 * Appends one post link for each X account a turn mentions, unless a link to it is already there.
 * `linked` carries the accounts already linked earlier in the discussion, so each is linked once.
 */
export function withLinks(text: string, sources: string[], linked = new Set<string>()) {
  const links: string[] = [];
  for (const url of sources) {
    const handle = handleOf(url);
    if (!handle || linked.has(handle.toLowerCase())) continue;
    if (text.includes(`x.com/${handle}/status/`)) { linked.add(handle.toLowerCase()); continue; }
    if (new RegExp(`@${handle}\\b`, "i").test(text)) {
      links.push(`🔗 @${handle}: ${url}`);
      linked.add(handle.toLowerCase());
    }
  }
  return links.length ? `${text}\n${links.join("\n")}` : text;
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
  return [header, section("✅ What they figured out", o.agreed), section("❔ Still open", o.differ), section("👉 Recommendation", o.recommendation)]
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

  async run(evidence?: string, sources: string[] = []): Promise<DiscussionResult> {
    const turns: Turn[] = [];
    const linked = new Set<string>();
    let agreed = false;
    for (let i = 0; i < this.maxRounds * 2 && !this.stopped; i++) {
      const me: SpeakerName = i % 2 === 0 ? "chatgpt" : "claude";
      await this.phone.typing(true);
      const raw = await this.speakers[me].say(systemPrompt(me), turnPrompt(this.topic, evidence, turns, this.notes, me, sources)).finally(() => void this.phone.typing(false));
      if (this.stopped) break;
      const turn = { speaker: me, ...readTurn(raw) };
      turns.push(turn);
      await this.phone.send(`${LABEL[me]}: ${withLinks(turn.text, sources, linked)}${turn.agrees ? "\n✓ converging" : ""}`);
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
        `Topic: ${this.topic}\n\nDiscussion:\n${turns.map((t) => `${t.speaker === "chatgpt" ? "ChatGPT" : "Claude"}: ${t.text}`).join("\n\n")}\n\nSummarize what they worked out, as JSON only: {"agreed": [...], "differ": [...], "recommendation": [...]}. "agreed" is what they figured out together, "differ" is what's still open, "recommendation" is the next move. Each item is one short bullet (under 18 words), 1-3 items per list; leave "differ" empty if nothing is open.`,
      )
      .finally(() => void this.phone.typing(false));
    const parsed = parseOutcome(outcome);
    const message = formatOutcome(`🤝 ${agreed ? "They converged" : `After ${Math.ceil(turns.length / 2)} round${Math.ceil(turns.length / 2) === 1 ? "" : "s"}`}`, parsed);
    await this.phone.send(message);
    return { turns, outcome: message, agreed, stopped: false };
  }
}
