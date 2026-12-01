import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { detectGitRepo } from '../git/detect.js';
import type { SummaryOutput } from '../github/types.js';
import { parseGitHubPRUrl, REVIEW_ROUTE_META } from '../prompts/review.js';
import { ListOpenPRsOutputSchema } from '../tools/list-open-prs.js';
import type { PollOutput } from '../tools/poll.js';

const help = `Usage:
  /pr                 Review the current branch PR, or list open PRs
  /pr review <target> Review a specific PR (short form: /pr <target>)
  /pr status <target> Show review and CI status without starting a review
  /pr help            Show this help

Target: a PR number in this repository, owner/repo#123, or a GitHub PR URL.`;
const missingRepository = 'No GitHub repository found. Open a GitHub checkout or use owner/repo#123 or a GitHub PR URL.';
const options = { timeout: 25_000 };

type Reply = { kind: 'display' | 'review'; text: string };
const display = (text: string): Reply => ({ kind: 'display', text });

function oneLine(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').trim();
}

async function readTool(client: Client, name: string, args: Record<string, unknown>): Promise<unknown> {
  const result = await client.callTool({ name, arguments: args }, undefined, options);
  if (result.isError) throw new Error(`Could not read ${name}.`);
  if (result.structuredContent) return result.structuredContent;
  const content = Array.isArray(result.content) ? result.content[0] : undefined;
  if (!content || content.type !== 'text') throw new Error(`Unexpected response from ${name}.`);
  return JSON.parse(content.text);
}

async function showQueue(client: Client, repository: { owner: string; repo: string }): Promise<Reply> {
  const { repositories } = ListOpenPRsOutputSchema.parse(await readTool(client, 'pr_list_open_prs', { repositories: [repository] }));
  const [result] = repositories;
  if (!result) throw new Error('The MCP server did not return the repository queue.');
  const lines = [`Open PRs in ${result.repository}`];
  if (result.status === 'unavailable') lines.push('Queue unavailable.');
  if (result.status === 'partial') lines.push('Queue incomplete. Showing only the PRs that could be read.');
  if (result.status === 'complete' && !result.pullRequests.length) lines.push('No open PRs.');
  for (const { number, title, isDraft, url } of result.pullRequests) {
    lines.push(`#${number}${isDraft ? ' [draft]' : ''} ${oneLine(title)} — ${url}`);
  }
  return display(lines.join('\n'));
}

async function showStatus(client: Client, target: { owner: string; repo: string; pr: number }): Promise<Reply> {
  const { owner, repo, pr } = target;
  const [review, ci] = await Promise.allSettled([
    readTool(client, 'pr_summary', target) as Promise<SummaryOutput>,
    readTool(client, 'pr_poll_updates', { ...target, include: ['status'] }) as Promise<PollOutput>,
  ]);
  const lines = [`Status for ${owner}/${repo}#${pr}`];
  lines.push(review.status === 'fulfilled'
    ? `Review: ${review.value.unresolved} unresolved / ${review.value.total} total`
    : 'Review: unavailable');
  const status = ci.status === 'fulfilled' ? ci.value.updates.checkStatus : null;
  if (!status?.headSha) {
    lines.push('CI: unavailable');
  } else {
    const sources = Object.values(status.sources);
    const incomplete = sources.includes('unavailable');
    const state = status.state ?? (incomplete ? (sources.includes('available') ? 'incomplete' : 'unavailable') : 'no checks reported');
    lines.push(`CI: ${state}${incomplete && status.state ? ' (incomplete)' : ''} at ${status.headSha}`);
    for (const { context, state: checkState } of status.checks) {
      lines.push(`  ${oneLine(context)}: ${checkState}`);
    }
  }
  return display(lines.join('\n'));
}

export async function runOmpCommand(input: string): Promise<Reply> {
  const args = input.trim().split(/\s+/).filter(Boolean);
  if (args.length === 1 && ['help', '--help'].includes(args[0])) return display(help);

  const status = args[0] === 'status';
  if (status || args[0] === 'review') args.shift();
  const [rawTarget] = args;
  const explicit = rawTarget ? parseGitHubPRUrl(rawTarget) : null;
  const number = rawTarget && /^\d+$/.test(rawTarget) ? Number(rawTarget) : 0;
  const numberOnly = Number.isSafeInteger(number) && number > 0;
  if (args.length > 1 || (status && !rawTarget) || (rawTarget && !explicit && !numberOnly)) {
    return display(`Invalid /pr arguments.\n\n${help}`);
  }
  const repository = explicit ?? (numberOnly || !rawTarget ? detectGitRepo() : null);
  if (!repository) return display(missingRepository);
  if (!process.env.GITHUB_PERSONAL_ACCESS_TOKEN) {
    return display('GitHub authentication is missing. Set GITHUB_PERSONAL_ACCESS_TOKEN before starting oh-my-pi.');
  }

  const client = new Client({ name: 'pr-review-omp', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [fileURLToPath(new URL('../index.js', import.meta.url))],
    cwd: process.cwd(),
    env: Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined)),
    stderr: 'ignore',
  });
  try {
    await client.connect(transport, options);
    if (status) return await showStatus(client, { owner: repository.owner, repo: repository.repo, pr: explicit?.pr ?? number });
    const result = await client.getPrompt({ name: 'review', arguments: rawTarget ? { pr: rawTarget } : {} }, options);
    const route = result._meta?.[REVIEW_ROUTE_META] as { kind?: string; repository?: { owner: string; repo: string } } | undefined;
    if (route?.kind === 'discover') return await showQueue(client, route.repository ?? repository);
    const content = result.messages[0]?.content;
    if (content?.type === 'text') {
      if (route?.kind === 'notice') return display(content.text.replaceAll('/pr:review', '/pr review'));
      if (route?.kind === 'review') return { kind: 'review', text: content.text };
    }
    throw new Error('The MCP server did not return a supported review route.');
  } finally {
    await client.close();
  }
}
