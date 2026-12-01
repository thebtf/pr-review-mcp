/**
 * Unit tests for pr_poll_updates — T012 (waitState in poll agent entries).
 */

import { Octokit } from '@octokit/rest';
import { describe, it, expect, vi } from 'vitest';
import { prPollUpdates } from './poll.js';
import type { GitHubClient } from '../github/client.js';

// ============================================================================
// Mock GitHubClient
// ============================================================================

function makeMockClient(): GitHubClient {
  // graphql is called for both listThreads and listReviews; return a shape that
  // satisfies both queries with empty result sets.
  return {
    graphql: vi.fn().mockResolvedValue({
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [],
            pageInfo: { hasNextPage: false, endCursor: null },
            totalCount: 0,
          },
          reviews: {
            nodes: [],
          },
        },
      },
    }),
  } as unknown as GitHubClient;
}

// ============================================================================
// Mock Octokit for agent status fetch
// ============================================================================

function makeMockOctokit(overrides: { commits?: unknown[]; prData?: object } = {}) {
  const paginateFn = vi.fn().mockImplementation(async (_method: unknown, _opts: unknown) => {
    return overrides.commits ?? [];
  }) as unknown as Octokit['paginate'];
  (paginateFn as unknown as { iterator: ReturnType<typeof vi.fn> }).iterator = vi.fn().mockImplementation(
    async function*() { /* no pages */ },
  );

  return {
    pulls: {
      get: vi.fn().mockResolvedValue({
        data: {
          merged: false,
          state: 'open',
          head: { sha: 'abc123' },
          ...(overrides.prData ?? {}),
        },
      }),
      listCommits: vi.fn(),
    },
    issues: {
      listComments: vi.fn(),
    },
    repos: {
      listCommitStatusesForRef: vi.fn(),
    },
    checks: {
      listForRef: vi.fn().mockResolvedValue({ data: { check_runs: [] } }),
    },
    paginate: paginateFn,
    request: vi.fn().mockRejectedValue(new Error('not mocked')),
  } as unknown as Octokit;
}

// ============================================================================
// T012 — waitState in poll response agent entries
// ============================================================================

describe('prPollUpdates — CI status', () => {
  const base = '/repos/acme/api';
  const run = (name: string, conclusion: string | null, status = 'completed') => ({
    name, status, conclusion, output: { title: null },
  });
  const status = (context: string, state: string) => ({ context, state, description: null });
  const json = Response.json;
  const checkRuns = (runs: ReturnType<typeof run>[], options?: ResponseInit) =>
    json({ total_count: runs.length, check_runs: runs }, options);

  function fixture(replies: (url: URL) => Response, head = 'current') {
    const fetch = vi.fn<typeof globalThis.fetch>(async input => {
      const parsed = new URL(input instanceof Request ? input.url : input);
      const response = parsed.pathname === `${base}/pulls/1` ? json({ head: { sha: head } }) : replies(parsed);
      Object.defineProperty(response, 'url', { value: parsed.href });
      return response;
    });
    const octokit = new Octokit({ request: { fetch } });
    return {
      fetch,
      poll: async () => (await prPollUpdates({
        owner: 'acme', repo: 'api', pr: 1, compact: true, include: ['status'],
      }, makeMockClient(), octokit)).updates.checkStatus,
    };
  }

  it('reads all Check Run pages and treats skipped and neutral as terminal', async () => {
    const { poll, fetch } = fixture(url => {
      if (url.pathname.endsWith('/statuses')) return json([]);
      expect(url.pathname).toBe(`${base}/commits/current/check-runs`);
      expect(url.searchParams.get('filter')).toBe('latest');
      if (url.searchParams.get('page') === '2') return checkRuns([run('docs', 'skipped'), run('lint', 'neutral')]);
      const next = new URL(url);
      next.searchParams.set('page', '2');
      return checkRuns([run('build', 'success')], { headers: { link: `<${next}>; rel="next"` } });
    });
    expect(await poll()).toMatchObject({
      headSha: 'current', sources: { checkRuns: 'available', commitStatuses: 'available' },
      state: 'success', total: 3, passed: 1, pending: 0, skipped: 1, neutral: 1,
    });
    expect(fetch.mock.calls).toHaveLength(4);
  });

  it('keeps a red Check Run separate from a same-name green latest commit status', async () => {
    const { poll } = fixture(url => url.pathname.endsWith('/statuses')
      ? json([status('build', 'success'), status('build', 'failure')])
      : checkRuns([run('build', 'failure')]));
    expect(await poll()).toMatchObject({
      state: 'failure', total: 2, passed: 1, failed: 1, checks: [
        { source: 'commit_status', context: 'build', state: 'success' },
        { source: 'check_run', context: 'build', state: 'failure' },
      ]
    });
  });

  it('uses the new SHA and does not confuse running, empty and unreadable results', async () => {
    const old = fixture(url => url.pathname.endsWith('/statuses') ? json([])
      : checkRuns([run('build', null, 'in_progress')]), 'old');
    const current = fixture(url => {
      expect(url.pathname).toMatch(/\/commits\/new\//);
      return url.pathname.endsWith('/statuses') ? json([]) : checkRuns([]);
    }, 'new');
    const unavailable = fixture(() => json({ message: 'forbidden' }, { status: 403 }));
    const client = makeMockClient();
    expect(await old.poll()).toMatchObject({ headSha: 'old', state: 'pending', pending: 1 });
    expect(await current.poll()).toMatchObject({
      headSha: 'new', state: null, total: 0,
      sources: { checkRuns: 'available', commitStatuses: 'available' }
    });
    expect(await unavailable.poll()).toMatchObject({
      state: null, total: 0,
      sources: { checkRuns: 'unavailable', commitStatuses: 'unavailable' }
    });
    const noHead = new Octokit({ request: { fetch: async () => json({}, { status: 404 }) } });
    const result = await prPollUpdates({ owner: 'acme', repo: 'api', pr: 1, compact: true, include: ['status'] }, client, noHead);
    expect(result.updates.checkStatus).toMatchObject({
      headSha: null, state: null,
      sources: { checkRuns: 'unavailable', commitStatuses: 'unavailable' }
    });
  });

  it.each(['success', 'failure'])('preserves a readable %s without claiming green on incomplete data', async conclusion => {
    const { poll } = fixture(url => url.pathname.endsWith('/statuses')
      ? json({ message: 'forbidden' }, { status: 403 })
      : checkRuns([run('build', conclusion)]));
    expect(await poll()).toMatchObject({
      state: conclusion === 'failure' ? 'failure' : null,
      sources: { checkRuns: 'available', commitStatuses: 'unavailable' },
      checks: [{ context: 'build', state: conclusion }]
    });
  });
});

describe('prPollUpdates — waitState in agent entries when include=[agents]', () => {
  it('includes waitState on non-ready agents when include contains agents', async () => {
    const client = makeMockClient();
    // since is 2 minutes ago — within coderabbit's 5-minute expected window → normal
    const since = new Date(Date.now() - 120_000).toISOString();
    const octokit = makeMockOctokit();

    const result = await prPollUpdates(
      { owner: 'acme', repo: 'api', pr: 1, compact: true, since, include: ['agents'] },
      client,
      octokit,
    );

    const agentsStatus = result.updates.agentsStatus;
    expect(agentsStatus).not.toBeNull();

    // At least one agent entry should be present (default agents = coderabbit)
    expect(agentsStatus!.agents.length).toBeGreaterThan(0);

    for (const agent of agentsStatus!.agents) {
      if (!agent.ready) {
        // Non-ready agents must have a waitState
        expect(agent.waitState).toBeDefined();
        expect(['normal', 'slow', 'stalled', 'provider_limit', 'timed_out']).toContain(agent.waitState);
        expect(typeof agent.expectedTimeExceeded).toBe('boolean');
      }
    }
  });

  it('omits agentsStatus when agents not in include list', async () => {
    const client = makeMockClient();
    const since = new Date(Date.now() - 60_000).toISOString();
    const octokit = makeMockOctokit();

    const result = await prPollUpdates(
      { owner: 'acme', repo: 'api', pr: 2, compact: true, since, include: ['commits'] },
      client,
      octokit,
    );

    expect(result.updates.agentsStatus).toBeNull();
  });

  it('ready agents do not have waitState set', async () => {
    const client = makeMockClient();
    const since = new Date(Date.now() - 60_000).toISOString();
    const octokit = makeMockOctokit();

    const result = await prPollUpdates(
      { owner: 'acme', repo: 'api', pr: 3, compact: true, since, include: ['agents'] },
      client,
      octokit,
    );

    const agentsStatus = result.updates.agentsStatus;
    if (agentsStatus) {
      for (const agent of agentsStatus.agents) {
        if (agent.ready) {
          // Ready agents keep original shape — waitState not injected
          expect(agent.waitState).toBeUndefined();
        }
      }
    }
  });
});
