import type { VectorStore } from "../store/interface.js";
import type { FeedbackCounts, Memory, MemoryKind } from "../types.js";
import { isDurableKind } from "../write/kind.js";
import { appendTag } from "../write/facets.js";

/**
 * Rules promotion: the missing lifecycle step between "a row exists" and "a row is
 * durable knowledge".
 *
 * Kinds are decided at write time from wording (ADR-0021), and `strength`/`useCount`
 * accumulate afterwards (R2, ADR-0016 amendment) — but nothing ever let evidence of
 * use change what a row *is*. A note that answered the same question every week for a
 * month stayed a note, decayed on the note window, and disappeared from the brief
 * while a one-off "decision" nobody ever read stayed durable by assertion. This pass
 * closes that loop deterministically:
 *
 * - **Use is the evidence, not the wording.** A row qualifies on retrieval count
 *   (`useCount`), reinforced strength, explicit pinning, or — at one use — a durable
 *   kind. Nothing here calls a model; the numbers already exist.
 * - **Promotion is additive and reversible.** It appends the plain tag
 *   `rule:promoted` and raises `importance` to the rule floor. No kind is rewritten
 *   (a promoted `note` is still a note; it just carries proof of use now), no row is
 *   archived, and removing the tag restores the old behaviour.
 * - **Diff first, like triage.** The default run writes nothing; `apply: true` is the
 *   only mode that touches rows. Re-running is a no-op because a tagged row is
 *   reported as `alreadyRules`, never promoted twice.
 *
 * The tag is deliberately *not* a facet prefix: facets are text-derived join keys and
 * `rederiveTags` drops text-derived facets on a rewrite (ADR-0046). A rule is a
 * decision about a row, not a property of its sentence, so it lives in the plain tag
 * group and survives re-embedding.
 */

/** The tag a promoted row carries. Plain (not a facet) so a rewrite cannot drop it. */
export const RULE_TAG = "rule:promoted";

/** The importance floor a promotion writes. Above every kind default except a named decision. */
export const RULE_IMPORTANCE = 0.8;

/** Retrievals a non-durable row needs before its use is evidence rather than a glance. */
export const RULE_MIN_USES = 2;

/** The score below which even a well-used row is not worth the durable label. */
export const RULE_MIN_SCORE = 0.25;

/** How many uses saturate the usage term; log1p makes the fifth use worth the first. */
const USAGE_SATURATION = 5;

/**
 * The ordering lift a promoted rule gets in retrieval. Applied to the score only —
 * never to the relevance gate. A rule still has to match the query; what it no longer
 * has to do is out-rank an unrelated recent row by accident.
 */
export const RULE_RECALL_BOOST = 0.12;

/**
 * The ordering sank a row the write gates demoted (`curation:*`) gets. Same rule as
 * the boost: it orders survivors, it never admits or rejects. Without it a row the
 * store already judged low-value could still win on recency and strength.
 */
export const DEMOTED_RECALL_PENALTY = 0.08;

/** A promoted row, by the one fact the resolver needs: its tag. */
export function isRule(memory: Pick<Memory, "tags">): boolean {
  return (memory.tags ?? []).some((tag) => String(tag).toLowerCase() === RULE_TAG);
}

/** A row the write-time curation ladder sank (`curation:progress`, `curation:low-value`, …). */
export function isCuratedDemoted(memory: Pick<Memory, "tags">): boolean {
  return (memory.tags ?? []).some((tag) => String(tag).toLowerCase().startsWith("curation:"));
}

/**
 * Whether a row's use is evidence at all. Kept separate from the score so a test can
 * say "this one was never asked for" without depending on a weight.
 *
 * A pin is an explicit human "keep this" (ADR-0011) and counts by itself; a durable
 * kind only needs one retrieval, because its claim already survived review at write
 * time; everything else needs `RULE_MIN_USES`.
 *
 * Explicit votes (improvement 3) override the retrieval count in both directions:
 * one `useful` is evidence even on a non-durable row, and more `unhelpful` than
 * `useful` vetoes a row the retrieval loop would otherwise have promoted. That veto
 * is the whole reason the vote exists — `useCount` cannot tell a row that answered a
 * question from one that kept appearing in the top five.
 */
export function hasRuleEvidence(memory: Memory, votes?: FeedbackCounts): boolean {
  if (memory.isDeleted !== 0 || memory.status !== "active" || memory.knowledgeId !== null) return false;
  if (votes && votes.unhelpful > votes.useful) return false;
  if (votes && votes.useful > 0) return true;
  if (memory.pin === 1) return true;
  if (isDurableKind(memory.kind)) return memory.useCount >= 1;
  return memory.useCount >= RULE_MIN_USES;
}

/**
 * The promotion score, 0..1. Every term is already on the row; the weights are the
 * argument:
 *   - usage 0.40 — the strongest evidence, log-saturated so a hot week cannot bury a
 *     steady month;
 *   - strength 0.25 — reinforcement's own number, and the one decay reads;
 *   - importance 0.20 — what the write-time judge thought, kept as a minority vote;
 *   - durable kind 0.10, pin 0.05 — evidence the row was already trusted;
 *   - explicit votes ±0.08 — the only term that is a judgement rather than a count.
 */
export function ruleScore(memory: Memory, votes?: FeedbackCounts): number {
  if (!hasRuleEvidence(memory, votes)) return 0;
  const usage = Math.min(1, Math.log1p(Math.max(0, memory.useCount)) / Math.log1p(USAGE_SATURATION));
  const useful = Math.min(1, Math.log1p(votes?.useful ?? 0) / Math.log1p(3));
  const unhelpful = Math.min(1, Math.log1p(votes?.unhelpful ?? 0) / Math.log1p(3));
  const score =
    0.4 * usage +
    0.25 * Math.max(0, Math.min(1, memory.strength)) +
    0.2 * Math.max(0, Math.min(1, memory.importance)) +
    0.1 * (isDurableKind(memory.kind) ? 1 : 0) +
    0.05 * (memory.pin === 1 ? 1 : 0) +
    0.08 * (useful - unhelpful);
  return Math.max(0, Math.min(1, score));
}

/** One row the pass would promote / did promote, with the numbers behind it. */
export interface PromotionCandidate {
  id: string;
  namespace: string;
  kind: MemoryKind;
  /** The evidence score that cleared `RULE_MIN_SCORE`. */
  rule: number;
  useCount: number;
  project: string | null;
  importanceFrom: number;
  /** Always at least `RULE_IMPORTANCE`; an already-higher row keeps its number. */
  importanceTo: number;
  /** Explicit votes behind the decision (0 when nobody has voted). */
  useful: number;
  unhelpful: number;
}

export interface PromotionReport {
  /** Every live row the scan read. */
  scanned: number;
  partitions: number;
  /** Would promote / did promote. */
  candidates: PromotionCandidate[];
  /** Rows already carrying `rule:promoted` — the idempotency count, never rewritten. */
  alreadyRules: number;
  /** `apply` was passed and the writes actually ran. */
  applied: boolean;
}

export interface PromotionOptions {
  /** Write the promotions. Default false — the diff is the product, like triage. */
  apply?: boolean;
  /** Restrict the sweep. Default: every partition the store holds. */
  namespaces?: string[];
  /** Restrict to one project slug (`null` = the unscoped backlog); omit = every project. */
  project?: string | null;
  /** Test seam: clock for any future age term. Currently unused; kept explicit. */
  now?: number;
}

/** `list()` defaults to 100 rows; a partition can hold hundreds. */
const PAGE_SIZE = 500;

/**
 * Scan, diff, then optionally write.
 *
 * Every write goes through `updateMeta` for the same reason triage's does: the SQL
 * store's trailing `noteChange` expires the decoded partition snapshots (ADR-0034),
 * and a tags patch reindexes the facet postings in the same transaction. A promotion
 * that bypassed it would leave the daemon scoring a rule by its old importance until
 * restart.
 */
export async function runPromotion(store: VectorStore, opts: PromotionOptions = {}): Promise<PromotionReport> {
  const apply = opts.apply === true;
  const namespaces = opts.namespaces && opts.namespaces.length > 0
    ? [...new Set(opts.namespaces)]
    : await store.distinctNamespaces();
  const project = opts.project;

  const report: PromotionReport = {
    scanned: 0,
    partitions: namespaces.length,
    candidates: [],
    alreadyRules: 0,
    applied: false,
  };

  for (const namespace of namespaces) {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const { memories, total } = await store.list({
        namespace,
        project,
        status: "active",
        includeDeleted: false,
        limit: PAGE_SIZE,
        offset,
        withVectors: false,
      });
      // One query per page, not per row: the votes are read here and handed to the
      // pure score, so the policy stays testable without a store.
      const votes = store.feedbackCounts
        ? await store.feedbackCounts(memories.map((m) => m.id))
        : new Map<string, FeedbackCounts>();
      for (const memory of memories) {
        report.scanned++;
        if (memory.isDeleted !== 0 || memory.status !== "active" || memory.knowledgeId !== null) continue;
        if (isRule(memory)) {
          report.alreadyRules++;
          continue;
        }
        const held = votes.get(memory.id);
        const score = ruleScore(memory, held);
        if (score < RULE_MIN_SCORE) continue;
        const importanceTo = Math.max(memory.importance, RULE_IMPORTANCE);
        report.candidates.push({
          id: memory.id,
          namespace,
          kind: memory.kind,
          rule: score,
          useCount: memory.useCount,
          project: memory.project,
          importanceFrom: memory.importance,
          importanceTo,
          useful: held?.useful ?? 0,
          unhelpful: held?.unhelpful ?? 0,
        });
        if (apply) {
          await store.updateMeta(
            memory.id,
            { importance: importanceTo, tags: appendTag(memory.tags, RULE_TAG) },
            { reason: "promote:rule" }
          );
        }
      }
      // `status` is not part of list()'s ORDER BY, and promotion changes only
      // importance and tags, so the offset window cannot shift under the scan.
      if (memories.length === 0 || offset + memories.length >= total) break;
    }
  }

  report.candidates.sort((a, b) => b.rule - a.rule || a.id.localeCompare(b.id));
  report.applied = apply;
  return report;
}

/** One stored rule as the read side reports it. */
export interface RuleRow {
  id: string;
  namespace: string;
  kind: MemoryKind;
  project: string | null;
  text: string;
  rule: number;
  useCount: number;
  importance: number;
  strength: number;
  createdAt: number;
  lastUsedAt: number | null;
}

export interface RulesOptions {
  namespaces?: string[];
  project?: string | null;
  /** Default 50. Rules are a short list by design; a catalogue is not a brief. */
  limit?: number;
}

/**
 * The promoted rules, best evidence first. A read, never a write: an empty list means
 * the pass has not run or nothing earned it, not that the store is broken.
 *
 * Scans live rows because `rule:promoted` is a plain tag, not a facet — the same
 * bounded page walk triage uses, and the same reason: a tag filter does not exist on
 * `list`, and adding one for a short list would be a schema-shaped answer to a
 * policy question.
 */
export async function readRules(store: VectorStore, opts: RulesOptions = {}): Promise<RuleRow[]> {
  const limit = Math.max(1, opts.limit ?? 50);
  const namespaces = opts.namespaces && opts.namespaces.length > 0
    ? [...new Set(opts.namespaces)]
    : await store.distinctNamespaces();
  const out: RuleRow[] = [];
  for (const namespace of namespaces) {
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const { memories, total } = await store.list({
        namespace,
        project: opts.project,
        status: "active",
        includeDeleted: false,
        limit: PAGE_SIZE,
        offset,
        withVectors: false,
      });
      const votes = store.feedbackCounts
        ? await store.feedbackCounts(memories.map((m) => m.id))
        : new Map<string, FeedbackCounts>();
      for (const memory of memories) {
        if (memory.isDeleted !== 0 || memory.status !== "active" || !isRule(memory)) continue;
        out.push({
          id: memory.id,
          namespace,
          kind: memory.kind,
          project: memory.project,
          text: memory.text,
          rule: ruleScore(memory, votes.get(memory.id)),
          useCount: memory.useCount,
          importance: memory.importance,
          strength: memory.strength,
          createdAt: memory.createdAt,
          lastUsedAt: memory.lastUsedAt,
        });
      }
      if (memories.length === 0 || offset + memories.length >= total) break;
    }
  }
  return out
    .sort((a, b) => b.rule - a.rule || b.useCount - a.useCount || a.id.localeCompare(b.id))
    .slice(0, limit);
}

/** The diff summary the CLI and the HTTP route render. */
export function renderPromotionReport(report: PromotionReport): string {
  const head =
    `${report.applied ? "applied" : "dry run — nothing written"}: scanned ${report.scanned} row(s) across ` +
    `${report.partitions} partition(s)` +
    `${report.applied ? "" : " (re-run with --apply to write)"}`;
  const counts =
    `→ ${report.applied ? "promoted" : "would promote"} ${report.candidates.length}, ` +
    `already rules ${report.alreadyRules}`;
  const lines = [head, counts];
  for (const c of report.candidates.slice(0, 5)) {
    lines.push(
      `  ${report.applied ? "promote" : "would promote"} [${c.id}] ` +
        `(${c.kind}, rule ${c.rule.toFixed(2)}, uses ${c.useCount}, votes +${c.useful}/-${c.unhelpful}, ` +
        `importance ${c.importanceFrom} → ${c.importanceTo})`
    );
  }
  return lines.join("\n");
}

/** One line per rule for the list command. */
export function renderRule(row: RuleRow): string {
  return `[${row.rule.toFixed(2)}] (${row.kind}, uses ${row.useCount}) ${row.text.replace(/\s+/g, " ").slice(0, 160)}`;
}
