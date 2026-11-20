import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { api } from '../lib/api';
import type { AgentStatus, AgentTraceStep, Memory, SearchResult, SearchResultItem } from '../lib/api';
import { respond, preflight } from '../lib/agent';
import type { AgentBlock } from '../lib/agent';
import { score3, truncate, relTime } from '../lib/format';
import { explainSegments } from '../lib/score';
import { ScoreBar } from '../components/ScoreBar';
import { Badge } from '../components/Badge';
import { IconArrowUp, IconCheck, IconShield } from '../components/Icons';

/**
 * ADR-0043 — the Agent view: a conversation over your own store. The brain is
 * `lib/agent.ts` (LLM tool loop when the daemon has a key, deterministic commands
 * when it does not — the toolbar pill names which one answered). The view
 * itself only renders blocks and keeps the thread: every number a block shows came
 * off the wire, the same D4 rule Recall runs under.
 *
 * The thread persists in localStorage (capped) rather than the hash: a conversation
 * is session state, not a shareable query. Refresh restores it; a namespace switch
 * starts a fresh one, because mixing partitions inside one transcript would mislead.
 */

const THREAD_KEY = 'om-agent-thread';
const THREAD_LIMIT = 40;
const MAX_INPUT = 2000;

interface Turn {
  id: number;
  role: 'user' | 'agent';
  blocks: AgentBlock[];
}

function loadThread(namespace: string): Turn[] {
  try {
    const raw = localStorage.getItem(`${THREAD_KEY}:${namespace}`);
    if (raw === null) return [];
    const parsed = JSON.parse(raw) as { role?: string; blocks?: unknown }[];
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((t) => (t.role === 'user' || t.role === 'agent') && Array.isArray(t.blocks))
      .slice(-THREAD_LIMIT)
      .map((t, i) => ({ id: i, role: t.role as 'user' | 'agent', blocks: t.blocks as AgentBlock[] }));
  } catch {
    return [];
  }
}

function saveThread(namespace: string, turns: Turn[]): void {
  try {
    localStorage.setItem(`${THREAD_KEY}:${namespace}`, JSON.stringify(turns.slice(-THREAD_LIMIT)));
  } catch {
    // A full or blocked storage must not take the conversation down with it.
  }
}

/** The intro is a designed answer, not a greeting: it names what the agent can do. */
const INTRO: Turn[] = [
  {
    id: -1,
    role: 'agent',
    blocks: [
      {
        kind: 'text',
        text: 'Ask your memory a question, save a fact, or request a project brief. Every write uses the normal curation gate, and every answer shows its supporting results.',
      },
    ],
  },
];

function Blocks({ blocks }: { blocks: AgentBlock[] }) {
  return (
    <>
      {blocks.map((b, i) => (
        <Block key={i} block={b} />
      ))}
    </>
  );
}

function Block({ block }: { block: AgentBlock }) {
  switch (block.kind) {
    case 'text':
      return <p className="agent-text">{block.text}</p>;
    case 'hits':
      return <Hits result={block.result} />;
    case 'saved':
      return <Saved memory={block.memory} />;
    case 'rejected':
      return (
        <div
          role="alert"
          className="card"
          style={{ padding: '12px 14px', borderLeft: '2px solid var(--danger)', display: 'flex', flexDirection: 'column', gap: 8, maxWidth: 620 }}
        >
          <div className="row" style={{ gap: 8, fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--danger)' }}>
            <IconShield size={13} />
            <span>{block.title}</span>
          </div>
          <p style={{ fontSize: 13, lineHeight: 1.7, color: 'var(--dim)' }}>{block.advice}</p>
        </div>
      );
    case 'brief':
      return (
        <div className="card" style={{ padding: '4px 14px', maxWidth: 620 }}>
          <pre
            style={{
              margin: 0,
              padding: '10px 0',
              fontFamily: 'var(--font-mono)',
              fontSize: 12,
              lineHeight: 1.7,
              whiteSpace: 'pre-wrap',
              overflowWrap: 'anywhere',
              color: 'var(--fg)',
            }}
          >
            {block.result.text}
          </pre>
          <div className="legend" style={{ borderTop: '1px solid var(--hairline)', padding: '8px 0' }}>
            <span>
              {block.result.tokensUsed} / {block.result.budgetTokens} tokens
            </span>
            {block.result.truncated ? <span>truncated</span> : null}
          </div>
        </div>
      );
    case 'stats':
      return (
        <div className="card" style={{ padding: '12px 14px', maxWidth: 620, display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div className="mono" style={{ fontSize: 12, color: 'var(--fg)' }}>
            {block.namespace} · {block.total} rows
          </div>
          <div className="legend">
            {Object.entries(block.byType).map(([t, n]) => (
              <span key={t}>
                <span className={`tdot ${t}`} aria-hidden="true" />
                {t} {n}
              </span>
            ))}
          </div>
        </div>
      );
    case 'trace':
      return <Trace steps={block.steps} model={block.model} />;
    case 'error':
      return (
        <div
          role="alert"
          className="mono"
          style={{ fontSize: 12, lineHeight: 1.6, color: 'var(--danger)', whiteSpace: 'pre-wrap' }}
        >
          {block.text}
        </div>
      );
  }
}

function Hit({ hit }: { hit: SearchResultItem }) {
  return (
    <div className="hit" style={{ padding: '12px 0' }}>
      <div className="hit-head">
        <span className={`tdot ${hit.type}`} aria-hidden="true" />
        <span className="mono" style={{ fontSize: 11, color: 'var(--dim)' }}>
          {hit.type}
        </span>
        {hit.status !== 'active' ? <Badge kind="warn">{hit.status}</Badge> : null}
        {hit.pin === 1 ? <Badge kind="accent">pinned</Badge> : null}
        <span className="spacer" />
        <span className="hit-score">{score3(hit.score)}</span>
      </div>
      <div className="hit-text">{truncate(hit.text, 300)}</div>
      {hit.explain ? <ScoreBar segments={explainSegments(hit.explain)} total={hit.score} /> : null}
    </div>
  );
}

function Hits({ result }: { result: SearchResult }) {
  if (result.memories.length === 0) {
    const floor = result.diagnostics?.threshold;
    return (
      <div className="empty" style={{ textAlign: 'left', maxWidth: 620 }}>
        No results passed the relevance floor. An empty answer is valid, not a failure.
        {floor !== undefined ? <span className="mono"> floor {score3(floor)}.</span> : null}
      </div>
    );
  }
  return (
    <div className="list" style={{ maxWidth: 620 }}>
      {result.memories.map((m, i) => (
        <div key={m.id} style={{ padding: '2px 14px', borderTop: i === 0 ? undefined : '1px solid var(--hairline)' }}>
          <Hit hit={m} />
        </div>
      ))}
      <div className="hit" style={{ padding: '8px 14px' }}>
        <div className="legend">
          <span>
            Budget: {result.tokensUsed} tokens{result.truncated ? ' · truncated' : ''}
          </span>
        </div>
      </div>
    </div>
  );
}

function Saved({ memory }: { memory: Memory }) {
  return (
    <div
      className="card"
      style={{ padding: '12px 14px', borderLeft: '2px solid var(--ok)', maxWidth: 620, display: 'flex', flexDirection: 'column', gap: 7 }}
    >
      <div className="row" style={{ gap: 8, fontFamily: 'var(--font-mono)', fontSize: 12, color: 'var(--ok)' }}>
        <IconCheck size={13} />
        <span>Saved to {memory.namespace}</span>
      </div>
      <p style={{ fontSize: 13, lineHeight: 1.65, color: 'var(--fg)', overflowWrap: 'anywhere' }}>{memory.text}</p>
      <div className="legend">
        <span>{memory.type}</span>
        <span>imp {score3(memory.importance)}</span>
        <span>{truncate(memory.id, 20)}</span>
        <span>{relTime(memory.createdAt)}</span>
      </div>
    </div>
  );
}

function Trace({ steps, model }: { steps: AgentTraceStep[]; model: string }) {
  return (
    <div className="steps" aria-label="工具轨迹">
      <div className="steps-cap">
        worked · {steps.length} step{steps.length === 1 ? '' : 's'} · {model}
      </div>
      {steps.map((s, i) => (
        <div key={i} className="step">
          <span style={{ color: 'var(--faint)' }}>{String(i + 1).padStart(2, '0')}</span>
          <span>
            <b>{s.tool}</b> · {s.summary}
          </span>
        </div>
      ))}
    </div>
  );
}

function Thinking(): ReactNode {
  // SMIL, not a spinner and not a CSS keyframe (the project's own motion ban):
  // three dots breathing opacity, same trick the other views' skeletons use.
  return (
    <div className="step" aria-label="Agent is working">
      {[0, 1, 2].map((i) => (
        <svg key={i} width={5} height={5} viewBox="0 0 5 5" aria-hidden="true">
          <circle cx="2.5" cy="2.5" r="2.5" fill="var(--faint)">
            <animate attributeName="opacity" values=".3;1;.3" keyTimes="0;.5;1" dur="1.1s" begin={`${i * 0.15}s`} repeatCount="indefinite" />
          </circle>
        </svg>
      ))}
      <span style={{ color: 'var(--faint)' }}>Working…</span>
    </div>
  );
}

export default function AgentView({ namespace }: { namespace: string }) {
  const [turns, setTurns] = useState<Turn[]>(INTRO);
  const [input, setInput] = useState('');
  const [busy, setBusy] = useState(false);
  const [status, setStatus] = useState<AgentStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [lastAttempt, setLastAttempt] = useState('');
  const [showLatest, setShowLatest] = useState(false);
  const idRef = useRef(0);
  const scroller = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const busyRef = useRef(false);
  const requestRef = useRef(0);
  const stickRef = useRef(true);

  useEffect(() => {
    requestRef.current += 1;
    busyRef.current = false;
    setBusy(false);
    setError(null);
    const restored = loadThread(namespace);
    idRef.current = restored.length;
    setTurns(restored.length === 0 ? INTRO : restored);
    setStatus(null);
    stickRef.current = true;
    void preflight().then(setStatus).catch(() => {});
  }, [namespace]);

  useEffect(() => {
    saveThread(namespace, turns.filter((t) => t.id !== -1));
  }, [namespace, turns]);

  useEffect(() => {
    const el = scroller.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [turns, busy]);

  useEffect(() => {
    const el = inputRef.current;
    if (el === null) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [input]);

  const send = useCallback(
    async (text: string, echo = true) => {
      const trimmed = text.trim();
      if (trimmed === '' || (busyRef.current && echo)) return;
      const request = ++requestRef.current;
      busyRef.current = true;
      setError(null);
      setLastAttempt(trimmed);
      setBusy(true);
      const history = turns.flatMap((turn) => {
        const content = turn.blocks.filter((b) => b.kind === 'text').map((b) => b.text).join('\n');
        return content === '' ? [] : [{ role: turn.role === 'agent' ? 'assistant' as const : 'user' as const, content }];
      });
      if (echo) {
        const userTurn: Turn = { id: idRef.current++, role: 'user', blocks: [{ kind: 'text', text: trimmed }] };
        setTurns((prev) => [...prev, userTurn]);
        stickRef.current = true;
      }
      setInput('');
      try {
        const result = await respond(trimmed, namespace, history);
        if (request !== requestRef.current) return;
        setTurns((prev) => [...prev, { id: idRef.current++, role: 'agent', blocks: result.blocks }]);
      } catch (e) {
        if (request === requestRef.current) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (request === requestRef.current) {
          busyRef.current = false;
          setBusy(false);
        }
      }
    },
    [namespace, turns],
  );

  function onKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>): void {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send(input);
    }
  }

  const canSend = input.trim() !== '' && !busy;

  return (
    <div className="agent-view">
      <div className="agent-toolbar">
        <h2>Agent</h2>
        <span className="chip">{status?.llm ? `llm · ${status.model ?? 'configured'}` : 'local · deterministic'}</span>
        <button type="button" className="ghost" onClick={() => {
          requestRef.current += 1;
          busyRef.current = false;
          setBusy(false);
          setError(null);
          setTurns(INTRO);
          stickRef.current = true;
        }}>Clear thread</button>
      </div>
      <div className="agent-scroll-wrap">
        <div
          ref={scroller}
          className="agent-scroller"
          onScroll={() => {
            const el = scroller.current;
            if (!el) return;
            const near = el.scrollHeight - el.scrollTop - el.clientHeight < 90;
            stickRef.current = near;
            setShowLatest(!near);
          }}
        >
          <div className={`thread${turns.length === 1 && turns[0]?.id === -1 && !busy ? ' thread-empty' : ''}`} role="log" aria-live="polite" aria-label="Agent conversation">
            {turns.map((t) =>
              t.role === 'user' ? (
                <div key={t.id} className="msg-user">
                  {t.blocks.map((b, i) => (b.kind === 'text' ? <span key={i}>{b.text}</span> : null))}
                </div>
              ) : (
                <div key={t.id} className="msg-agent">
                  <div className="agent-ava" aria-hidden="true" />
                  <div className="agent-body">
                    <div className="agent-name-row">
                      <span className="agent-name">open-memory</span>
                      <span className="chip">{status?.llm ? `agent · ${status.model ?? 'llm'}` : 'local · deterministic'}</span>
                    </div>
                    <Blocks blocks={t.blocks} />
                  </div>
                </div>
              ),
            )}
            {busy ? <div className="msg-agent"><div className="agent-ava" aria-hidden="true" /><div className="agent-body"><Thinking /></div></div> : null}
          </div>
        </div>
        {showLatest ? <button type="button" className="btn jump-latest" onClick={() => {
          const el = scroller.current;
          if (el) el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
          stickRef.current = true;
          setShowLatest(false);
        }}>↓ Jump to latest</button> : null}
      </div>
      {error !== null ? (
        <div role="alert" className="agent-error">
          <span>{error}</span>
          <button type="button" className="ghost" disabled={busy} onClick={() => void send(lastAttempt, false)}>Retry</button>
        </div>
      ) : null}

      <form className={`composer${busy ? ' is-busy' : ''}`} aria-busy={busy} onSubmit={(e) => { e.preventDefault(); void send(input); }}>
          <textarea
            ref={inputRef}
            value={input}
            rows={2}
            spellCheck={false}
            enterKeyHint="send"
            aria-label="Message the Agent"
            placeholder="Ask your memory…"
            maxLength={MAX_INPUT}
            onChange={(e) => setInput(e.currentTarget.value)}
            onKeyDown={onKeyDown}
          />
          <button type="submit" className="send" disabled={!canSend} aria-label={busy ? 'Working' : 'Send message'} title={busy ? 'Working…' : 'Send (Enter)'}>
            <span className="send-label">{busy ? '…' : 'Send'}</span>
            <IconArrowUp size={14} />
          </button>
        </form>
    </div>
  );
}
