import assert from 'node:assert/strict';

const base = '/repos/fixture/ci';
const run = (name, conclusion, status = 'completed') => ({ name, status, conclusion, output: { title: null } });
const status = (context, state) => ({ context, state, description: null });
const json = Response.json;
const checkRuns = (runs, options) => json({ total_count: runs.length, check_runs: runs }, options);
function unreadable() {
  throw new DOMException('GitHub request was aborted', 'AbortError');
}
const head = sha => json({ head: { sha } });
let currentHeadReads = 0;

export function checkStatusResponse(url, method) {
  if (method !== 'GET' || !url.pathname.startsWith(base + '/')) return;
  const segments = url.pathname.slice(base.length + 1).split('/');
  if (segments[0] === 'pulls' && segments.length === 2) {
    switch (segments[1]) {
      case '1': return head('only-runs');
      case '2': return head('mixed');
      case '3': return head(currentHeadReads++ === 0 ? 'old' : 'new');
      case '4': return head('both-unavailable');
      case '5': return head('partial-success');
      case '6': return head('partial-failure');
      case '7': return unreadable();
    }
  }
  if (segments[0] !== 'commits' || segments.length !== 3) return;
  const [, sha, collection] = segments;
  const secondPage = url.searchParams.get('page') === '2';
  const next = new URL(url);
  next.searchParams.set('page', '2');
  const link = { headers: { link: `<${next}>; rel="next"` } };
  if (collection === 'statuses') {
    if (sha === 'mixed') return secondPage ? json([status('build', 'failure')]) : json([status('build', 'success')], link);
    if (sha === 'both-unavailable' || sha === 'partial-success') return unreadable();
    if (['only-runs', 'old', 'new', 'partial-failure'].includes(sha)) return json([]);
    return;
  }
  if (collection !== 'check-runs' || url.searchParams.get('filter') !== 'latest') return;
  switch (sha) {
    case 'only-runs': return secondPage
      ? checkRuns([run('docs', 'skipped'), run('lint', 'neutral')])
      : checkRuns([run('build', 'success')], link);
    case 'mixed': return checkRuns([run('build', 'failure')]);
    case 'old': return checkRuns([run('build', null, 'in_progress')]);
    case 'new': return checkRuns([]);
    case 'both-unavailable': return unreadable();
    case 'partial-success': return checkRuns([run('build', 'success')]);
    case 'partial-failure': return secondPage ? unreadable() : checkRuns([run('build', 'failure')], link);
  }
}

export async function checkStatuses(call) {
  const poll = async pr => (await call('pr_poll_updates', {
    owner: 'fixture', repo: 'ci', pr, include: ['status'],
  }, { structured: false })).updates.checkStatus;
  const bothAvailable = { checkRuns: 'available', commitStatuses: 'available' };
  const bothUnavailable = { checkRuns: 'unavailable', commitStatuses: 'unavailable' };
  const check = (source, context, state) => ({ source, context, state, description: null });
  const counts = (headSha, sources, state, checks, { passed = 0, failed = 0, pending = 0, skipped = 0, neutral = 0 } = {}) => ({
    headSha, sources, state, checks, total: checks.length, passed, failed, pending, skipped, neutral,
  });

  assert.deepEqual(await poll(1), counts('only-runs', bothAvailable, 'success', [
    check('check_run', 'build', 'success'),
    check('check_run', 'docs', 'skipped'),
    check('check_run', 'lint', 'neutral'),
  ], { passed: 1, skipped: 1, neutral: 1 }));
  assert.deepEqual(await poll(2), counts('mixed', bothAvailable, 'failure', [
    check('commit_status', 'build', 'success'), check('check_run', 'build', 'failure'),
  ], { passed: 1, failed: 1 }));
  assert.deepEqual(await poll(3), counts('old', bothAvailable, 'pending', [
    check('check_run', 'build', 'pending'),
  ], { pending: 1 }));
  assert.deepEqual(await poll(3), counts('new', bothAvailable, null, []));
  assert.deepEqual(await poll(4), counts('both-unavailable', bothUnavailable, null, []));
  assert.deepEqual(await poll(5), counts('partial-success', { ...bothUnavailable, checkRuns: 'available' }, null, [
    check('check_run', 'build', 'success'),
  ], { passed: 1 }));
  assert.deepEqual(await poll(6), counts('partial-failure', { ...bothAvailable, checkRuns: 'unavailable' }, 'failure', [
    check('check_run', 'build', 'failure'),
  ], { failed: 1 }));
  assert.deepEqual(await poll(7), counts(null, bothUnavailable, null, []));
}
