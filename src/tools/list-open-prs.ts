import { z } from 'zod';
import { StructuredError, type GitHubClient } from '../github/client.js';
import { QUERIES } from '../github/queries.js';

export const ListOpenPRsInputSchema = z.object({
  repositories: z.array(z.object({
    owner: z.string().trim().regex(/^[a-z0-9-]+$/i),
    repo: z.string().trim().regex(/^[a-z0-9_.-]+$/i),
  })).min(1),
});

const OpenPRSchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  url: z.string().url(),
  isDraft: z.boolean(),
});

const OpenRepositorySchema = z.object({
  repository: z.string(),
  status: z.enum(['complete', 'partial', 'unavailable']),
  reason: z.enum(['not_found', 'read_failed', 'invalid_cursor']).optional(),
  pullRequests: z.array(OpenPRSchema),
});

export const ListOpenPRsOutputSchema = z.object({
  complete: z.boolean(),
  repositories: z.array(OpenRepositorySchema),
});

type Repository = z.infer<typeof ListOpenPRsInputSchema>['repositories'][number];
type OpenRepository = z.infer<typeof OpenRepositorySchema>;

interface OpenPRPage {
  repository: {
    pullRequests: {
      nodes: OpenRepository['pullRequests'];
      pageInfo: { endCursor: string | null; hasNextPage: boolean };
    };
  } | null;
}

async function readOpenRepository({ owner, repo }: Repository, client: GitHubClient): Promise<OpenRepository> {
  const repository = `${owner}/${repo}`;
  const pullRequests: OpenRepository['pullRequests'] = [];
  const seen = new Set<number>();
  const cursors = new Set<string>();
  let cursor: string | null = null;
  let reason: OpenRepository['reason'];

  for (; ;) {
    let page: OpenPRPage;
    try {
      page = await client.graphql<OpenPRPage>(QUERIES.listOpenPullRequests, { owner, repo, cursor });
    } catch (error) {
      reason = error instanceof StructuredError && error.kind === 'not_found' ? 'not_found' : 'read_failed';
      break;
    }
    if (!page.repository) {
      reason = 'not_found';
      break;
    }
    const { nodes, pageInfo } = page.repository.pullRequests;
    for (const { number, title, url, isDraft } of nodes) {
      if (seen.has(number)) continue;
      seen.add(number);
      pullRequests.push({ number, title, url, isDraft });
    }
    if (!pageInfo.hasNextPage) return { repository, status: 'complete', pullRequests };
    const next = pageInfo.endCursor;
    if (!next || cursors.has(next)) {
      reason = 'invalid_cursor';
      break;
    }
    cursors.add(next);
    cursor = next;
  }
  return {
    repository,
    status: cursor !== null || reason === 'invalid_cursor' ? 'partial' : 'unavailable',
    reason,
    pullRequests,
  };
}

export async function prListOpenPRs(
  { repositories }: z.infer<typeof ListOpenPRsInputSchema>,
  client: GitHubClient,
): Promise<z.infer<typeof ListOpenPRsOutputSchema>> {
  const results: OpenRepository[] = [];
  const seen = new Set<string>();
  for (const repository of repositories) {
    const key = `${repository.owner}/${repository.repo}`.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    results.push(await readOpenRepository(repository, client));
  }
  return { complete: results.every(({ status }) => status === 'complete'), repositories: results };
}
