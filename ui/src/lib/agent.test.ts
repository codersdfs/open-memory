import { beforeEach, describe, expect, it, vi } from 'vitest';
import { api } from './api';
import { respond, resetAgentStatusCache } from './agent';

vi.mock('./api', () => ({
  api: {
    agentStatus: vi.fn(),
    agentChat: vi.fn(),
    create: vi.fn(),
    brief: vi.fn(),
    stats: vi.fn(),
    search: vi.fn(),
  },
}));

const mocked = vi.mocked(api);

beforeEach(() => {
  vi.resetAllMocks();
  resetAgentStatusCache();
  mocked.agentStatus.mockResolvedValue({ llm: false, model: null, base: '' });
});

describe('agent conversation', () => {
  it('passes bounded text history to the LLM', async () => {
    mocked.agentStatus.mockResolvedValue({ llm: true, model: 'fixture', base: '' });
    mocked.agentChat.mockResolvedValue({ reply: 'It was 0.35.', model: 'fixture', trace: [] });
    const history = Array.from({ length: 30 }, (_, i) => ({ role: i % 2 ? 'assistant' as const : 'user' as const, content: `turn ${i}` }));
    const result = await respond('What was it?', 'default:default', history);
    expect(mocked.agentChat).toHaveBeenCalledWith({
      namespace: 'default:default',
      messages: [...history.slice(-23), { role: 'user', content: 'What was it?' }],
    });
    expect(result.blocks).toEqual([{ kind: 'text', text: 'It was 0.35.' }]);
  });

  it('falls back to English local remember when no model is configured', async () => {
    mocked.create.mockResolvedValue({ id: 'm1', namespace: 'default:default' } as never);
    await respond('Remember: use local storage', 'default:default');
    expect(api.create).toHaveBeenCalledWith({ namespace: 'default:default', type: 'semantic', text: 'use local storage', source: 'agent-chat' });
    expect(api.search).not.toHaveBeenCalled();
  });

  it('retains Chinese remember commands', async () => {
    mocked.create.mockResolvedValue({ id: 'm1', namespace: 'default:default' } as never);
    await respond('记住:守护进程只绑定本地', 'default:default');
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({ text: '守护进程只绑定本地' }));
  });

  it('keeps deterministic search fallback', async () => {
    mocked.search.mockResolvedValue({ memories: [], tokensUsed: 0, truncated: false, summary: null });
    const result = await respond('missing fact', 'default:default');
    expect(api.search).toHaveBeenCalledWith({ query: 'missing fact', namespace: 'default:default', k: 5, threshold: 0.35 });
    expect(result.blocks[0]).toEqual({ kind: 'text', text: 'Found 0 memories in default:default:' });
  });

  it('returns a retryable provider error instead of duplicating a local write', async () => {
    mocked.agentStatus.mockResolvedValue({ llm: true, model: 'fixture', base: '' });
    mocked.agentChat.mockRejectedValue(new Error('provider unavailable'));
    const result = await respond('Remember: one write only', 'default:default');
    expect(result.blocks[0]?.kind).toBe('error');
    expect(api.create).not.toHaveBeenCalled();
  });
});