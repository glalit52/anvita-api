import { and, desc, eq, gte, inArray, isNotNull } from "drizzle-orm";
import { db } from "../db/client.js";
import { automationSuggestions, messages, threads, workers, workspaces } from "../db/schema.js";
import { guessApps } from "../catalog/factory.js";
import { templates } from "../catalog/index.js";
import { newId } from "../lib/ids.js";

/**
 * The proactive engine: finds requests people make to Anvita again and again (in the web app,
 * Slack, WhatsApp or Teams) and suggests turning each into a Worker. Deterministic and cheap: no
 * model calls, so it can run for every workspace every day.
 *
 * A pattern qualifies when at least MIN_TIMES similar requests were made on at least MIN_DAYS
 * different days in the last WINDOW_DAYS days. A dismissed pattern is never suggested again.
 */
const WINDOW_DAYS = 30;
const MIN_TIMES = 3;
const MIN_DAYS = 2;
const SIMILARITY = 0.5;

const STOP = new Set(
  "a an the and or but if then else of for to in on at by with from into about as is are was were be been being do does did can could would should will shall may might must i me my we our you your he she it its they them their this that these those there here what which who whom whose when where why how all any each every some no not please pls kindly can't cannot just also again same now today yesterday tomorrow week month year last next new get give send make show tell let need want like hi hey hello thanks thank ok okay anvita".split(
    " ",
  ),
);
const MONTHS = /\b(jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\b/g;
const DAYS = /\b(mon|tue|tues|wed|thu|thur|thurs|fri|sat|sun)(day)?\b/g;

/** Words that carry the request's meaning: no numbers, dates, names of days/months or filler. */
export function keywords(text: string): string[] {
  const words = text
    .toLowerCase()
    .replace(/https?:\S+/g, " ")
    .replace(MONTHS, " ")
    .replace(DAYS, " ")
    .replace(/[^a-z\s-]/g, " ")
    .split(/[\s-]+/)
    .filter((w) => w.length >= 3 && !STOP.has(w))
    .map((w) => (w.length > 4 && w.endsWith("ies") ? w.slice(0, -3) + "y" : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1) : w));
  return [...new Set(words)];
}

const jaccard = (a: Set<string>, b: Set<string>) => {
  let inter = 0;
  for (const x of a) if (b.has(x)) inter++;
  return inter / (a.size + b.size - inter || 1);
};

export interface Request { text: string; at: Date; author: string }
export interface Pattern { fingerprint: string; keywords: string[]; examples: Request[] }

/** Group similar requests (greedy single pass against each group's first request). */
export function findPatterns(reqs: Request[]): Pattern[] {
  const groups: { seed: Set<string>; counts: Map<string, number>; items: Request[] }[] = [];
  for (const r of reqs) {
    const k = new Set(keywords(r.text));
    if (k.size < 2) continue;
    const g = groups.find((x) => jaccard(x.seed, k) >= SIMILARITY);
    if (g) {
      g.items.push(r);
      for (const w of k) g.counts.set(w, (g.counts.get(w) ?? 0) + 1);
    } else groups.push({ seed: k, counts: new Map([...k].map((w) => [w, 1])), items: [r] });
  }
  return groups
    .filter((g) => g.items.length >= MIN_TIMES && new Set(g.items.map((i) => i.at.toISOString().slice(0, 10))).size >= MIN_DAYS)
    .map((g) => {
      // The words most requests share describe the pattern; sorted so the key is stable.
      const top = [...g.counts.entries()].filter(([, n]) => n >= Math.ceil(g.items.length / 2)).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0])).slice(0, 5).map(([w]) => w);
      return { fingerprint: [...top].sort().join("+"), keywords: top, examples: g.items };
    })
    .filter((p) => p.keywords.length >= 2)
    .sort((a, b) => b.examples.length - a.examples.length);
}

/** The template that best covers a pattern, when one clearly does. */
export function matchTemplate(words: string[]): string | null {
  let best: { id: string; score: number } | null = null;
  for (const t of templates) {
    const tw = new Set(keywords(`${t.name} ${t.description}`));
    const score = words.filter((w) => tw.has(w)).length;
    if (score >= 2 && (!best || score > best.score)) best = { id: t.id, score };
  }
  return best?.id ?? null;
}

const CHANNEL_NAME: Record<string, string> = { web: "the app", slack: "Slack", whatsapp: "WhatsApp", teams: "Teams" };

/** Mine one workspace; returns how many new suggestions were created. */
export async function mineWorkspace(workspaceId: string): Promise<number> {
  const since = new Date(Date.now() - WINDOW_DAYS * 86_400_000);
  // Team requests only: customer conversations (widget, email, voice) are a Worker's job already.
  const rows = await db
    .select({ blocks: messages.blocks, at: messages.createdAt, author: messages.author, channel: threads.channel, workerId: threads.workerId })
    .from(messages)
    .innerJoin(threads, eq(threads.id, messages.threadId))
    .where(and(eq(messages.workspaceId, workspaceId), eq(messages.role, "user"), isNotNull(messages.authorId), gte(messages.createdAt, since), inArray(threads.channel, ["web", "slack", "whatsapp", "teams"])))
    .orderBy(desc(messages.createdAt))
    .limit(2000);
  const reqs: (Request & { channel: string })[] = rows
    .filter((r) => !r.workerId)
    .map((r) => ({ text: (r.blocks as { type: string; text?: string }[]).filter((b) => b.type === "text").map((b) => b.text ?? "").join(" ").trim(), at: r.at, author: r.author, channel: r.channel }))
    .filter((r) => r.text.length >= 12 && r.text.length <= 600);
  const patterns = findPatterns(reqs);
  if (!patterns.length) return 0;

  const known = new Set((await db.select({ fp: automationSuggestions.fingerprint }).from(automationSuggestions).where(eq(automationSuggestions.workspaceId, workspaceId))).map((r) => r.fp));
  // Skip patterns an existing Worker already covers (its name shares most of the keywords).
  const existing = (await db.select({ name: workers.name, description: workers.description }).from(workers).where(eq(workers.workspaceId, workspaceId))).map((w) => new Set(keywords(`${w.name} ${w.description ?? ""}`)));
  let created = 0;
  for (const p of patterns.slice(0, 5)) {
    if (known.has(p.fingerprint)) continue;
    if (existing.some((w) => p.keywords.filter((k) => w.has(k)).length >= Math.min(3, p.keywords.length))) continue;
    const ex = p.examples as (Request & { channel: string })[];
    const sample = [...ex].sort((a, b) => a.text.length - b.text.length)[0].text;
    const people = [...new Set(ex.map((e) => e.author))];
    const channels = [...new Set(ex.map((e) => CHANNEL_NAME[e.channel] ?? e.channel))];
    const days = new Set(ex.map((e) => e.at.toISOString().slice(0, 10))).size;
    const templateId = matchTemplate(p.keywords);
    const tpl = templateId ? templates.find((t) => t.id === templateId) : undefined;
    const short = sample.length > 70 ? `${sample.slice(0, 68)}…` : sample;
    const prompt = `${sample.replace(/[.!?]*$/, "")}. Do this automatically whenever it's needed instead of waiting to be asked${days >= 4 ? ", on a regular schedule" : ""}.${tpl ? ` (Similar to the “${tpl.name}” template.)` : ""}`;
    await db
      .insert(automationSuggestions)
      .values({
        id: newId("sug"),
        workspaceId,
        fingerprint: p.fingerprint,
        title: `Automate “${short}”`,
        evidence: `Asked ${ex.length} times on ${days} days in the last ${WINDOW_DAYS} days by ${people.slice(0, 3).join(", ")}${people.length > 3 ? ` and ${people.length - 3} more` : ""} in ${channels.join(" and ")}`,
        prompt,
        examples: ex.slice(0, 5).map((e) => e.text),
        apps: [...new Set([...(tpl?.apps ?? []), ...guessApps(ex.map((e) => e.text).join(" "))])].slice(0, 4),
        templateId,
        occurrences: ex.length,
      })
      .onConflictDoNothing();
    created++;
  }
  if (created) {
    const { notify } = await import("./notifications.js");
    await notify({ workspaceId, appId: "anvita", title: created === 1 ? "Anvita noticed a request you make often — automate it?" : `Anvita noticed ${created} requests you make often — automate them?`, meta: "Home → Suggested automations", href: "/home#suggestions" }).catch(() => {});
  }
  return created;
}

/** Daily job: every active workspace with recent chat activity. */
export async function mineAllWorkspaces(): Promise<number> {
  const since = new Date(Date.now() - 2 * 86_400_000);
  const active = await db.selectDistinct({ id: messages.workspaceId }).from(messages).innerJoin(workspaces, eq(workspaces.id, messages.workspaceId)).where(and(gte(messages.createdAt, since), eq(messages.role, "user"), eq(workspaces.status, "active")));
  let n = 0;
  const { flagOn } = await import("./controls.js");
  for (const w of active) if (await flagOn(w.id, "proactive_suggestions")) n += await mineWorkspace(w.id).catch(() => 0);
  return n;
}
