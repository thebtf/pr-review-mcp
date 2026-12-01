import { fileURLToPath } from 'node:url';

const launcher = fileURLToPath(new URL('./start-plugin-mcp.mjs', import.meta.url));
const serverName = 'pr-review-mcp:pr';
const completions = [
  { value: 'review', label: 'review', description: 'Review a PR or list open PRs' },
  { value: 'status', label: 'status', description: 'Read review and CI status' },
  { value: 'help', label: 'help', description: 'Show usage' },
];

export default function prReviewExtension(pi) {
  const display = text => pi.sendMessage({ customType: 'pr-review', content: text, display: true, excludeFromContext: true });
  pi.registerCommand('pr', {
    description: 'Review a pull request, list open PRs, or check review and CI status',
    getArgumentCompletions: prefix => completions.filter(({ value }) => value.startsWith(prefix)),
    async handler(args, ctx) {
      let reply;
      try {
        const result = await pi.exec('node', [launcher, '--omp-command', Buffer.from(args, 'utf8').toString('base64url')], {
          cwd: ctx.cwd,
          timeout: 70_000,
        });
        if (result.code !== 0 || result.killed) throw new Error('PR Review bridge failed');
        reply = JSON.parse(result.stdout);
        if (typeof reply.text !== 'string' || !['display', 'review'].includes(reply.kind)) throw new Error('Unexpected PR Review reply');
      } catch {
        display('PR Review could not read this request. Check that Node.js and npm are available and the PR Review plugin can start.');
        return;
      }
      if (reply.kind === 'display') {
        display(reply.text);
        return;
      }
      const tools = pi.getAllTools().filter(tool => tool.mcpServerName === serverName && tool.mcpToolName);
      const names = new Map(tools.map(tool => [tool.mcpToolName, tool.name]));
      const bootstrap = /(?:select:)?mcp__pr__(pr_\w+)/g;
      const required = ['pr_summary', ...Array.from(reply.text.matchAll(bootstrap), ([, name]) => name)];
      const missing = required.filter(name => !names.has(name));
      if (missing.length > 0) {
        display(`PR Review plugin tools are unavailable (${missing.join(', ')}). Reconnect the plugin before starting a review.`);
        return;
      }
      const prompt = reply.text.replace(/Load tools via MCPSearch:/g, 'Use these installed MCP tools:')
        .replace(bootstrap, (_, name) => names.get(name));
      pi.sendUserMessage(`Use only the MCP tools from the installed ${serverName} server for this review. Match each short tool name below to the corresponding registered tool from that server. Use the oh-my-pi task and subagent tools for delegation and progress. Do not commit, push, create, or merge a pull request without a separate request.\n\n${prompt}`, {
        attribution: 'agent',
        deliverAs: 'followUp',
      });
    },
  });
}
