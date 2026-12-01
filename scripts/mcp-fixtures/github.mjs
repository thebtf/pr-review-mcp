import { checkStatusResponse } from './check-status.mjs';
import { openQueueResponse } from './open-pr-queue.mjs';

function reviewResponse(url, method, body) {
  if (method === 'GET' && /^\/repos\/fixture\/ci\/(issues\/\d+\/comments|pulls\/\d+\/files)$/.test(url.pathname)) {
    return Response.json([]);
  }
  if (method !== 'POST' || url.pathname !== '/graphql' || typeof body !== 'string') return;
  const { query, variables } = JSON.parse(body);
  if (!/^\s*query\b/.test(query) || variables.owner?.toLowerCase() !== 'fixture' || variables.repo?.toLowerCase() !== 'ci') return;
  if (query.includes('pullRequests(states: $states')) {
    const item = { number: 1, headRefName: 'feature', reviewThreads: { nodes: [] }, comments: { totalCount: 0 } };
    return Response.json({ data: { repository: { pullRequests: { totalCount: 1, nodes: [item] } } } });
  }
  const pullRequest = {
    reviewThreads: { totalCount: 0, nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
    reviews: { nodes: [] },
    reviewDecision: 'REVIEW_REQUIRED',
    mergeStateStatus: 'BLOCKED',
  };
  if (query.includes('pullRequest(number: $pr)')) {
    return Response.json({ data: { repository: { pullRequest } } });
  }
}

globalThis.fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : input);
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  const response = url.origin === 'https://api.github.com' &&
    (checkStatusResponse(url, method) ?? openQueueResponse(url, method, init?.body) ?? reviewResponse(url, method, init?.body));
  if (!response) {
    console.error(`Unexpected GitHub request: ${method} ${url}`);
    process.exit(1);
  }
  Object.defineProperty(response, 'url', { value: url.href });
  return response;
};
