/**
 * Small statistics helpers, kept out of the stores so both can share them.
 *
 * `byVectorDim` is the MIN/MAX sweep `SqliteVectorStore.storedDim()`'s own comment asks
 * for, done one level up: that method still reads a single row because it feeds the
 * startup guard, which is load-bearing — this counts every row instead, so a partly
 * migrated store's widths are a number rather than a latent hazard.
 */

import type { Memory, MemoryStatus, MemoryType } from "./types.js";
import { KINDS, STATUSES, TYPES } from "./types.js";
import { isDurableKind, KIND_RETENTION_MS } from "./write/kind.js";
import { facetTagsOf } from "./write/facets.js";

/** Median of the values, 0 when there are none. Even counts average the middle pair. */
export function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

const DAY_MS = 24 * 60 * 60 * 1000;
// Same numbers as src/core/lifecycle/decay.ts. Duplicated on purpose: the UI has to
// be able to *preview* what decay will prune, and the preview must not be able to
// drift from the button that actually prunes. Since v0.4 the default pass archives,
// so the preview lists both the archive and the opt-in hard-pass candidates.
const EPISODIC_DECAY_MS = 90 * DAY_MS;
const WORKING_DECAY_MS = 7 * DAY_MS;
/** Hard-pass floor. Raised 0.3 → 0.5 because prune() tests importance AND strength. */
const LOW_IMPORTANCE = 0.5;
const ARCHIVE_AGE_MS = 30 * DAY_MS;
const ARCHIVE_IMPORTANCE_BELOW = 0.6;

/**
 * The P2 hotness rule (ADR-0016 amendment, 2026-11-07), mirrored here for the
 * preview — same deliberate duplication as the constants above, so a change to
 * `decay.ts` drifts the preview *visibly* instead of silently agreeing.
 * `log1p(use_count) × exp(−ln2 · age / window)`, half-life = the kind's window,
 * age from the last activity; keep line = one use one window past.
 */
function hotness(useCount: number, ageMs: number, halfLifeMs: number): number {
  return Math.log1p(useCount) * Math.exp(-Math.LN2 * (ageMs / halfLifeMs));
}
/** Same derivation as `decay.ts:HOTNESS_KEEP`: `log1p(1) · exp(−ln2)` = `ln2/2`. */
const ARCHIVE_HOTNESS_KEEP = Math.LN2 / 2;

const STRENGTH_BUCKETS = ["0-0.2", "0.2-0.4", "0.4-0.6", "0.6-0.8", "0.8-1"];
const AGE_BUCKETS = ["<1d", "1-7d", "7-30d", "30-90d", ">90d"];

export interface StatsBucket {
  label: string;
  count: number;
}

/** Compact on purpose — a candidate list with every 384-float embedding in it is not a preview. */
export interface DecayCandidate {
  id: string;
  type: MemoryType;
  createdAt: number;
  importance: number;
  strength: number;
  /** Above-threshold retrievals so far — the number the hotness preview reads (P2). */
  useCount: number;
  isDeleted: number;
  text: string;
  /**
   * What a decay run would do: `archive` is the default (reversible, status only),
   * `prune` only happens in the opt-in `hard` pass.
   */
  action: "archive" | "prune";
}

/** One side of an unjudged contradiction pair (P5, ADR-0047), as the console reads it. */
export interface PendingConflict {
  id: string;
  type: MemoryType;
  createdAt: number;
  text: string;
  /** The `conflict:*` facets the row carries — the entity(ies) the pair was named after. */
  conflicts: string[];
}

/**
 * Retrieval health (improvement 6): the numbers that answer "why doesn't it
 * remember" without re-running a benchmark. `neverRetrieved` is the audit ADR-0040
 * quoted; `hot` is the mirror image — rows winning every query. `explicitUseful` and
 * `explicitUnhelpful` come from the vote table, not from retrieval counts, which is
 * the distinction the whole feedback loop exists to make.
 */
export interface RetrievalAudit {
  rows: number;
  neverRetrieved: number;
  neverRetrievedRatio: number;
  /** Rows returned at least `HOT_USE_COUNT` times — candidates for promotion review. */
  hot: number;
  /** Promoted rules among the audited rows. */
  rules: number;
  explicitUseful: number;
  explicitUnhelpful: number;
  /** Live rows whose only "use" is being returned: no explicit vote either way. */
  unvoted: number;
}

/** `hot` begins where a row has been returned often enough to deserve a second look. */
export const HOT_USE_COUNT = 10;

export function auditRetrieval(
  memories: Memory[],
  votes: { useful: number; unhelpful: number },
  voted?: Set<string>
): RetrievalAudit {
  let rows = 0, neverRetrieved = 0, hot = 0, rules = 0, unvoted = 0;
  for (const m of memories) {
    if (m.isDeleted) continue;
    rows++;
    if (m.useCount <= 0 && m.lastUsedAt === null) neverRetrieved++;
    if (m.useCount >= HOT_USE_COUNT) hot++;
    if ((m.tags ?? []).some((t) => String(t).toLowerCase() === "rule:promoted")) rules++;
    if (m.useCount > 0 && !(voted?.has(m.id) ?? (votes.useful + votes.unhelpful > 0))) unvoted++;
  }
  return {
    rows,
    neverRetrieved,
    neverRetrievedRatio: rows === 0 ? 0 : neverRetrieved / rows,
    hot,
    rules,
    explicitUseful: votes.useful,
    explicitUnhelpful: votes.unhelpful,
    unvoted
  };
}

export interface StatsSummary {
  total: number;
  byType: Record<string, number>;
  byStatus: Record<string, number>;
  /** ADR-0021: what a row is for, not what shape it has. The durable kinds outlive age. */
  byKind: Record<string, number>;
  /** Rows per project slug; unscoped rows are keyed "(unscoped)". */
  byProject: Record<string, number>;
  active: number;
  deleted: number;
  pinned: number;
  /** Strength above its write-time value, or actually retrieved at least once. */
  reinforced: number;
  neverUsed: number;
  supersedesLinks: number;
  supersedeHeads: number;
  strength: StatsBucket[];
  age: StatsBucket[];
  decayCandidates: DecayCandidate[];
  /**
   * P5 (ADR-0047): readable-live rows wearing a `conflict:*` facet — writes stored while
   * the relation judge was absent, waiting on an adjudication. Counted over the
   * population `list()` shows by default (active, not tombstoned): a marker on a
   * tombstone names a pair that no longer exists. The rows themselves follow so the
   * console's pending panel groups the pairs without a second read.
   */
  pendingConflicts: number;
  pendingConflictRows: PendingConflict[];
  textChars: number;
  /** `length / 4`, the same heuristic the budget uses. A size, never a "saving". */
  textTokensEstimate: number;
  /** Rows per embedding width, tombstones included. Widths are keys because JSON. */
  byVectorDim: Record<string, number>;
}

/**
 * Everything the stats view shows, computed from rows that already exist.
 *
 * No recall log is read and none is written: the store does not persist a search
 * response, so any "tokens saved" figure would be invented. What it can say
 * honestly is what it holds, how strong it is, and what decay would take.
 */
export function summarize(memories: Memory[], now: number): StatsSummary {
  const byType: Record<string, number> = Object.fromEntries(TYPES.map((t) => [t, 0]));
  const byKind: Record<string, number> = Object.fromEntries(KINDS.map((k) => [k, 0]));
  const byProject: Record<string, number> = {};
  const byStatus: Record<string, number> = Object.fromEntries(STATUSES.map((s) => [s, 0]));
  const strength = STRENGTH_BUCKETS.map((label) => ({ label, count: 0 }));
  const age = AGE_BUCKETS.map((label) => ({ label, count: 0 }));
  const decayCandidates: DecayCandidate[] = [];
  const pendingConflictRows: PendingConflict[] = [];
  const byVectorDim: Record<string, number> = {};
  const heads = new Set<string>();
  let pins = 0, deleted = 0, active = 0, reinforced = 0, neverUsed = 0, supersedesLinks = 0, textChars = 0;

  for (const m of memories) {
    byType[m.type] = (byType[m.type] ?? 0) + 1;
    byKind[m.kind] = (byKind[m.kind] ?? 0) + 1;
    const projectKey = m.project ?? "(unscoped)";
    byProject[projectKey] = (byProject[projectKey] ?? 0) + 1;
    byStatus[m.status] = (byStatus[m.status] ?? 0) + 1;
    if (m.pin) pins++;
    if (m.isDeleted) deleted++; else active++;
    if (m.lastUsedAt !== null || m.strength > m.importance) reinforced++; else neverUsed++;
    if (m.supersedesId) { supersedesLinks++; heads.add(m.supersedesId); }
    textChars += m.text.length;
    // Every row, tombstones included, and a row with no vector is width 0.
    // Since ADR-0017 the store keeps vectors in their own table, but `list()`/`getById()`
    // attach them back onto the row (`attachVectors`), so the width is still the real
    // per-row width — which is what makes a partly migrated store visible here.
    const width = String((m.embedding ?? []).length);
    byVectorDim[width] = (byVectorDim[width] ?? 0) + 1;

    const sIdx = Math.min(STRENGTH_BUCKETS.length - 1, Math.max(0, Math.floor(m.strength / 0.2)));
    strength[sIdx]!.count++;
    // Age runs from the last use where there was one. Both store.prune()
    // (COALESCE(last_used_at, created_at) < cutoff AND importance <= ? AND strength <= ?)
    // and decay's archive pass key off this column, so the preview lists what they would take.
    const days = (now - (m.lastUsedAt ?? m.createdAt)) / DAY_MS;
    const aIdx = days < 1 ? 0 : days < 7 ? 1 : days < 30 ? 2 : days < 90 ? 3 : 4;
    age[aIdx]!.count++;

    if (m.isDeleted) continue;
    // P5 (ADR-0047): the pending-conflict queue. Only active rows count — an archived
    // row is out of every read the panel could adjudicate through, and a tombstone
    // already left above. The facet values come from the row's own tags through the
    // same `facetTagsOf` the invariant and the postings read, so the count, the panel
    // and the index cannot disagree about what a marker is.
    const conflicts = facetTagsOf(m.tags)
      .map((t) => t.toLowerCase())
      .filter((t) => t.startsWith("conflict:"));
    if (conflicts.length > 0 && m.status === "active") {
      pendingConflictRows.push({ id: m.id, type: m.type, createdAt: m.createdAt, text: m.text, conflicts });
    }
    // Mirrors src/core/lifecycle/decay.ts in its own order: the hard pass prunes, the
    // default pass archives. A row both would touch is listed once, as a prune, because
    // that is the stronger claim an operator has to opt into.
    const ageMs = now - (m.lastUsedAt ?? m.createdAt);
    const hardStale = m.type === "episodic"
      ? ageMs > EPISODIC_DECAY_MS && m.importance <= LOW_IMPORTANCE && m.strength <= LOW_IMPORTANCE
      : m.type === "working" && ageMs > WORKING_DECAY_MS;
    // ADR-0023: knowledge rows follow their file, not the clock, so the preview must
    // not advertise them as decay candidates the archive pass deliberately skips.
    // P2 (ADR-0016 amendment): the binary "never retrieved" test is gone — the row is
    // a candidate when its hotness fell under the keep line past its kind's window.
    const window = KIND_RETENTION_MS[m.kind] ?? ARCHIVE_AGE_MS;
    const clock = m.lastUsedAt ?? m.createdAt;
    const archiveStale = m.knowledgeId === null && !isDurableKind(m.kind) && m.status === "active"
      && now - clock > window
      && hotness(m.useCount, now - clock, window) < ARCHIVE_HOTNESS_KEEP
      && m.importance < ARCHIVE_IMPORTANCE_BELOW;
    const hardStaleRow = m.knowledgeId === null && hardStale;
    const action: DecayCandidate["action"] | null = hardStaleRow ? "prune" : archiveStale ? "archive" : null;
    if (action) {
      decayCandidates.push({
        id: m.id, type: m.type, createdAt: m.createdAt, importance: m.importance,
        strength: m.strength, useCount: m.useCount, isDeleted: m.isDeleted, text: m.text.slice(0, 120), action
      });
    }
  }

  return {
    total: memories.length, byType, byStatus, byKind, byProject, active, deleted, pinned: pins,
    reinforced, neverUsed, supersedesLinks, supersedeHeads: heads.size,
    strength, age, decayCandidates, pendingConflicts: pendingConflictRows.length, pendingConflictRows,
    textChars, textTokensEstimate: Math.round(textChars / 4), byVectorDim
  };
}
