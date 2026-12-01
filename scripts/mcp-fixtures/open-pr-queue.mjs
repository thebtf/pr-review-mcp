import assert from 'node:assert/strict';

function fixturePR(repo, number, isDraft = false, fields = {}) {
  return { number, title: `${repo} #${number}`, url: `https://github.com/fixture/${repo}/pull/${number}`, isDraft, ...fields };
}

const page = (nodes, endCursor = null, hasNextPage = endCursor !== null) => ({
  data: { repository: { pullRequests: { nodes, pageInfo: { endCursor, hasNextPage } } } },
});
const denied = { errors: [{ type: 'FORBIDDEN', message: 'Cannot read pull requests' }] };

export function openQueueResponse(url, method, body) {
  if (url.pathname !== '/graphql' || method !== 'POST' || typeof body !== 'string') return;
  const { query, variables } = JSON.parse(body);
  if (!/^\s*query OpenPullRequests\b/.test(query) || /\bmutation\b/.test(query) || !/states:\s*\[OPEN\]/.test(query)) return;
  const { owner, repo, cursor } = variables;
  if (owner !== 'fixture') return;
  const first = cursor == null;
  switch (repo) {
    case 'parent':
      return first ? Response.json(page([])) : undefined;
    case 'with-discussion':
      if (first) return Response.json(page([fixturePR(repo, 7, false, { reviewThreads: { totalCount: 1 } })], 'next'));
      if (cursor === 'next') return Response.json(page([fixturePR(repo, 7), fixturePR(repo, 8)]));
      break;
    case 'red-without-discussion':
      return first ? Response.json(page([fixturePR(repo, 7, true, { reviewThreads: { totalCount: 0 }, ci: 'FAILURE' })])) : undefined;
    case 'denied':
    case 'denied-two':
    case 'denied-three':
      return first ? Response.json(denied) : undefined;
    case 'missing-error':
      return first ? Response.json({ errors: [{ type: 'NOT_FOUND', message: 'Repository not found' }] }) : undefined;
    case 'missing':
      return first ? Response.json({ data: { repository: null } }) : undefined;
    case 'partial':
      if (first) return Response.json(page([fixturePR(repo, 11)], 'next'));
      if (cursor === 'next') return Response.json(denied);
      break;
    case 'repeating':
      if (first) return Response.json(page([fixturePR(repo, 13)], 'next'));
      if (cursor === 'next') return Response.json(page([fixturePR(repo, 12)], 'next'));
      break;
    case 'missing-cursor':
      return first ? Response.json(page([], null, true)) : undefined;
  }
}

export async function checkOpenQueue(call) {
  const queue = (...repos) => call('pr_list_open_prs', { repositories: repos.map(repo => ({ owner: 'fixture', repo })) });
  const listed = (repo, pullRequests, status = 'complete', reason) => ({
    repository: `fixture/${repo}`, status, pullRequests, ...(reason ? { reason } : {}),
  });
  const complete = [
    listed('parent', []),
    listed('with-discussion', [fixturePR('with-discussion', 7), fixturePR('with-discussion', 8)]),
    listed('red-without-discussion', [fixturePR('red-without-discussion', 7, true)]),
  ];
  const result = { complete: true, repositories: complete };
  assert.deepEqual(await queue('parent', 'with-discussion', 'red-without-discussion', 'WITH-DISCUSSION'), result);
  assert.deepEqual(await queue('parent', 'with-discussion', 'red-without-discussion'), result);
  assert.deepEqual(await queue('parent', 'denied', 'denied-two', 'denied-three', 'missing-error', 'red-without-discussion', 'partial', 'missing'), {
    complete: false,
    repositories: [
      complete[0],
      ...['denied', 'denied-two', 'denied-three'].map(repo => listed(repo, [], 'unavailable', 'read_failed')),
      listed('missing-error', [], 'unavailable', 'not_found'), complete[2],
      listed('partial', [fixturePR('partial', 11)], 'partial', 'read_failed'),
      listed('missing', [], 'unavailable', 'not_found'),
    ],
  });
  assert.deepEqual(await queue('repeating', 'missing-cursor'), {
    complete: false,
    repositories: [
      listed('repeating', [fixturePR('repeating', 13), fixturePR('repeating', 12)], 'partial', 'invalid_cursor'),
      listed('missing-cursor', [], 'partial', 'invalid_cursor'),
    ],
  });
}
