/**
 * pr_poll_updates tool - Stateless polling for PR review updates
 *
 * Returns new comments, resolved threads, commits, check status, and agent completion since a timestamp.
 * Enables review cycle automation without stateful monitoring.
 */

import type { Octokit } from '@octokit/rest';
import { z } from 'zod';
import { getOctokit } from '../github/octokit.js';
import { GitHubClient } from '../github/client.js';
import { fetchAllThreads } from './shared.js';
import type { ListComment } from '../github/types.js';
import {
  fetchAgentStatus,
  type AgentStatus,
  type AgentsStatus,
} from '../agents/completion-detector.js';
import { classifyWaitState, type WaitState, type WaitStateFields } from './wait-state.js';
import { classifyFinding, computeMergeReadiness, type ClassifiedFinding } from '../review/classify-unresolved.js';
export type { WaitState, WaitStateFields } from './wait-state.js';

// ============================================================================
// Schema
// ============================================================================

export const PollInputSchema = z.object({
  owner: z.string().min(1, 'Repository owner is required'),
  repo: z.string().min(1, 'Repository name is required'),
  pr: z.number().int().positive('PR number must be positive'),
  since: z.string().datetime().optional(),
  include: z.array(z.enum(['comments', 'reviews', 'commits', 'status', 'agents'])).optional(),
  compact: z.boolean().optional().default(true)
});

export type PollInput = z.infer<typeof PollInputSchema>;

// ============================================================================
// Types
// ============================================================================

export type { AgentStatus, AgentsStatus } from '../agents/completion-detector.js';

/** Agent entry in the poll response, augmented with wait-state diagnostics */
export interface PollAgentStatus extends AgentStatus {
  waitState?: WaitState;
  expectedTimeExceeded?: boolean;
  noProgressSinceMs?: number | null;
  providerClue?: string;
}

export interface PollAgentsStatus {
  allAgentsReady: boolean;
  agents: PollAgentStatus[];
}

export interface CommitInfo {
  sha: string;
  message: string;
  author: string;
  date: string;
}

export interface CheckInfo {
  source: 'commit_status' | 'check_run';
  context: string;
  state: 'success' | 'failure' | 'pending' | 'error' | 'skipped' | 'neutral';
  description: string | null;
}

export interface CommentsSummary {
  total: number;
  unresolved: number;
  new: number;
  bySeverity: Record<string, number>;
  bySource: Record<string, number>;
  mergeReadiness?: {
    mergeReady: boolean;
    reviewReady: boolean;
    notes: string[];
    unresolvedByClass: Record<string, number>;
  };
}

export interface PollOutput {
  hasUpdates: boolean;
  cursor: string; // ISO timestamp for next poll
  since: string | null; // The timestamp we polled from
  updates: {
    newComments?: ListComment[];
    commentsSummary?: CommentsSummary;
    resolvedThreads: string[];
    newCommits: CommitInfo[];
    checkStatus: {
      headSha: string | null;
      sources: { commitStatuses: 'available' | 'unavailable'; checkRuns: 'available' | 'unavailable' };
      state: 'success' | 'failure' | 'pending' | null;
      total: number;
      passed: number;
      failed: number;
      pending: number;
      skipped: number;
      neutral: number;
      checks: CheckInfo[];
    } | null;
    agentsStatus: PollAgentsStatus | null;
  };
}

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Fetch new commits since timestamp
 */
async function fetchCommitsSince(
  owner: string,
  repo: string,
  pr: number,
  since: string | null,
  octokit?: Octokit
): Promise<CommitInfo[]> {
  try {
    const ok = octokit ?? getOctokit();
    const commits = await ok.paginate(
      ok.pulls.listCommits,
      { owner, repo, pull_number: pr, per_page: 100 }
    );

    const sinceDate = since ? new Date(since) : null;
    const newCommits: CommitInfo[] = [];

    for (const commit of commits) {
      const commitDate = commit.commit.committer?.date;
      if (!commitDate) continue;

      if (!sinceDate || new Date(commitDate) > sinceDate) {
        newCommits.push({
          sha: commit.sha.slice(0, 7),
          message: commit.commit.message.split('\n')[0].slice(0, 80),
          author: commit.commit.author?.name || commit.author?.login || 'unknown',
          date: commitDate
        });
      }
    }

    return newCommits;
  } catch {
    return [];
  }
}

function checkRunState(status: string, conclusion: string | null): CheckInfo['state'] {
  if (status !== 'completed') return 'pending';
  switch (conclusion) {
    case 'success':
    case 'skipped':
    case 'neutral':
      return conclusion;
    default:
      return 'failure';
  }
}

function commitStatusState(state: string): CheckInfo['state'] {
  switch (state) {
    case 'success':
    case 'pending':
    case 'failure':
      return state;
    default:
      return 'error';
  }
}

async function fetchCheckStatus(
  owner: string,
  repo: string,
  pr: number,
  octokit?: Octokit
): Promise<NonNullable<PollOutput['updates']['checkStatus']>> {
  const result: NonNullable<PollOutput['updates']['checkStatus']> = {
    headSha: null,
    sources: { commitStatuses: 'unavailable', checkRuns: 'unavailable' },
    state: null,
    total: 0,
    passed: 0,
    failed: 0,
    pending: 0,
    skipped: 0,
    neutral: 0,
    checks: [],
  };

  let ok: Octokit;
  let headSha: string;
  try {
    ok = octokit ?? getOctokit();
    const { data } = await ok.pulls.get({ owner, repo, pull_number: pr });
    headSha = data.head.sha;
  } catch {
    return result;
  }

  result.headSha = headSha;
  const params = { owner, repo, ref: headSha, per_page: 100 };
  const runs: CheckInfo[] = [];
  const [statusesRead, runsRead] = await Promise.allSettled([
    (async () => {
      const contexts = new Set<string>();
      for await (const { data } of ok.paginate.iterator(ok.repos.listCommitStatusesForRef, params)) {
        for (const status of data) {
          const contextKey = status.context.toLowerCase();
          if (contexts.has(contextKey)) continue;
          contexts.add(contextKey); // GitHub returns newest statuses first.
          result.checks.push({
            source: 'commit_status', context: status.context,
            state: commitStatusState(status.state), description: status.description,
          });
        }
      }
    })(),
    (async () => {
      for await (const { data } of ok.paginate.iterator(ok.checks.listForRef, { ...params, filter: 'latest' })) {
        for (const run of data) {
          runs.push({
            source: 'check_run', context: run.name,
            state: checkRunState(run.status, run.conclusion), description: run.output.title,
          });
        }
      }
    })(),
  ]);
  if (statusesRead.status === 'fulfilled') result.sources.commitStatuses = 'available';
  if (runsRead.status === 'fulfilled') result.sources.checkRuns = 'available';
  for (const run of runs) result.checks.push(run);
  for (const check of result.checks) {
    switch (check.state) {
      case 'success': result.passed++; break;
      case 'failure':
      case 'error': result.failed++; break;
      case 'pending': result.pending++; break;
      case 'skipped': result.skipped++; break;
      case 'neutral': result.neutral++; break;
    }
  }
  result.total = result.checks.length;
  if (result.failed > 0) result.state = 'failure';
  else if (result.pending > 0) result.state = 'pending';
  else if (result.total > 0 && statusesRead.status === 'fulfilled' && runsRead.status === 'fulfilled') result.state = 'success';
  return result;
}

/**
 * Find resolved threads
 */
async function fetchResolvedThreadIds(
  owner: string,
  repo: string,
  pr: number,
  since: string | null,
  client: GitHubClient
): Promise<string[]> {
  if (!since) return [];

  try {
    const { comments } = await fetchAllThreads(client, owner, repo, pr, { maxItems: 500 });
    return comments
      .filter(c => c.resolved)
      .map(c => c.threadId);
  } catch {
    return [];
  }
}

// ============================================================================
// Main Function
// ============================================================================

export async function prPollUpdates(
  input: PollInput,
  client: GitHubClient,
  sessionOctokit?: Octokit,
): Promise<PollOutput> {
  const validated = PollInputSchema.parse(input);
  const { owner, repo, pr, since, include, compact } = validated;

  // Default: include all update types except agents
  const includeTypes = include || ['comments', 'reviews', 'commits', 'status'];

  const now = new Date().toISOString();

  // Fetch resolved threads and comments in a single call to avoid duplicate API requests
  let resolvedThreads: string[] = [];
  let commentsResult: { comments: import('../github/types.js').ProcessedComment[]; cursor: string | null; hasMore: boolean } = {
    comments: [],
    cursor: null,
    hasMore: false
  };

  if (includeTypes.includes('comments') || includeTypes.includes('reviews')) {
    commentsResult = await fetchAllThreads(client, owner, repo, pr, { maxItems: 500 });

    // Extract resolved threads if reviews are included
    if (includeTypes.includes('reviews')) {
      resolvedThreads = commentsResult.comments
        .filter(c => c.resolved)
        .map(c => c.threadId);
    }
  }

  // Parallel fetch of other update types
  const [commits, checkStatus, agentsStatus] = await Promise.all([
    includeTypes.includes('commits')
      ? fetchCommitsSince(owner, repo, pr, since || null, sessionOctokit)
      : Promise.resolve([]),

    includeTypes.includes('status')
      ? fetchCheckStatus(owner, repo, pr, sessionOctokit)
      : Promise.resolve(null),

    includeTypes.includes('agents')
      ? fetchAgentStatus(owner, repo, pr, since || null, sessionOctokit)
      : Promise.resolve(null)
  ]);

  // Filter comments by timestamp if since is provided
  let newComments: ListComment[] | undefined;
  let commentsSummary: CommentsSummary | undefined;
  let newCommentCount = 0;

  if (includeTypes.includes('comments')) {
    const sinceDate = since ? new Date(since) : null;

    const filteredComments = commentsResult.comments.filter(c => {
      if (!sinceDate) return true;
      const commentDate = c.createdAt ? new Date(c.createdAt) : null;
      return commentDate && commentDate > sinceDate;
    });

    newCommentCount = filteredComments.length;

    if (compact) {
      // Compact mode: return summary instead of full comment list
      const allComments = commentsResult.comments;
      let unresolved = 0;
      const bySeverity: Record<string, number> = {};
      const bySource: Record<string, number> = {};
      const classifiedFindings: ClassifiedFinding[] = [];

      for (const c of allComments) {
        if (!c.resolved) {
          unresolved++;
          const sev = c.severity ?? 'unknown';
          bySeverity[sev] = (bySeverity[sev] ?? 0) + 1;
          const src = c.source ?? 'unknown';
          bySource[src] = (bySource[src] ?? 0) + 1;

          classifiedFindings.push(classifyFinding({
            threadId: c.threadId,
            outdated: c.outdated ?? false,
            resolved: false,
            severity: c.severity ?? 'N/A',
            source: c.source ?? 'unknown',
          }));
        }
      }

      // agentsStatus is available from the parallel fetch above; classifiedAgentsStatus
      // is computed later (it augments entries that are already resolved here).
      const allAgentsReady = agentsStatus?.allAgentsReady ?? undefined;

      commentsSummary = {
        total: allComments.length,
        unresolved,
        new: newCommentCount,
        bySeverity,
        bySource,
        mergeReadiness: computeMergeReadiness({ classifiedFindings, allAgentsReady }),
      };
    } else {
      // Full mode: return complete comment list (legacy behavior)
      newComments = filteredComments.map(c => ({
        id: c.id,
        threadId: c.threadId,
        file: c.file,
        line: c.line,
        severity: c.severity,
        source: c.source,
        title: c.title,
        resolved: c.resolved,
        hasAiPrompt: c.aiPrompt !== null
      }));
    }
  }

  // Augment agent entries with wait-state classification for non-ready agents.
  // elapsedMs is measured from the `since` cursor — when absent, treat as 0.
  const sinceTs = since ? new Date(since).getTime() : Date.now();
  const pollElapsedMs = Date.now() - sinceTs;
  const classifiedAgentsStatus: PollAgentsStatus | null = agentsStatus
    ? {
      allAgentsReady: agentsStatus.allAgentsReady,
      agents: agentsStatus.agents.map((a: AgentStatus): PollAgentStatus => {
        if (a.ready) return a;
        const fields = classifyWaitState(
          a.agentId,
          pollElapsedMs,
          false, // poll has no per-agent timeout tracking; timed_out is handled by await-reviews
          a.lastComment,
          undefined,
        );
        return { ...a, ...fields };
      }),
    }
    : null;

  // Determine if there are updates including agent activity
  const hasAgentUpdates = classifiedAgentsStatus?.agents?.some((a: PollAgentStatus) => a.ready) ?? false;

  const hasUpdates =
    newCommentCount > 0 ||
    commits.length > 0 ||
    resolvedThreads.length > 0 ||
    hasAgentUpdates;

  return {
    hasUpdates,
    cursor: now,
    since: since || null,
    updates: {
      ...(includeTypes.includes('comments')
        ? compact
          ? { commentsSummary }
          : { newComments: newComments ?? [] }
        : {}
      ),
      resolvedThreads,
      newCommits: commits,
      checkStatus,
      agentsStatus: classifiedAgentsStatus,
    }
  };
}
