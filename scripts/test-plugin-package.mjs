import assert from 'node:assert/strict';
import { execFile, execFileSync } from 'node:child_process';
import { promisify } from 'node:util';
import { copyFile, mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = join(root, '.work', 'tmp');
const created = await mkdir(scratch, { recursive: true });
const temp = await mkdtemp(join(scratch, 'pr-review plugin-'));
const options = { cwd: root, encoding: 'utf8', windowsHide: true };
let registry;

try {
  const [packed] = JSON.parse(execFileSync(process.execPath, [
    process.env.npm_execpath, 'pack', '--json', '--pack-destination', temp,
  ], options));
  assert.ok(packed.filename);
  execFileSync('tar', ['-xf', join(temp, packed.filename), '-C', temp], options);
  const bundle = join(temp, 'package');
  const read = path => readFile(join(bundle, path), 'utf8');
  const json = async path => JSON.parse(await read(path));
  const pkg = await json('package.json');
  const claude = await json('.claude-plugin/plugin.json');
  const codex = await json('.codex-plugin/plugin.json');
  const marketplace = await json('.claude-plugin/marketplace.json');
  const codexMarketplace = await json('.agents/plugins/marketplace.json');
  for (const manifest of [claude, codex]) {
    assert.equal(manifest.name, pkg.name);
    assert.equal(manifest.version, pkg.version);
  }
  assert.equal(claude.mcpServers, undefined);
  assert.equal(marketplace.name, codexMarketplace.name);
  assert.deepEqual(marketplace.plugins.map(({ name, source }) => ({ name, source })), [{ name: pkg.name, source: './' }]);
  assert.deepEqual(codexMarketplace.plugins.map(({ name, source }) => ({ name, source })), [{
    name: pkg.name, source: { source: 'local', path: './' },
  }]);
  const { pr: claudeServer } = (await json('.mcp.json')).mcpServers;
  const { pr: codexServer } = (await json(codex.mcpServers)).mcpServers;
  assert.equal(claudeServer.command, 'node');
  assert.equal(codexServer.command, 'node');
  const [launcher] = claudeServer.args.map(arg => arg.replace('${CLAUDE_PLUGIN_ROOT}/', './'));
  assert.deepEqual(codexServer.args, [launcher]);
  await read(launcher);
  await read('agents/pr-reviewer.md');
  await read('commands/review.md');
  const patch = await read(pkg.dsh.bundle.patch);
  assert.match(patch, /@deepseek-ai\/dsh-mcp-client/);
  assert.match(patch, /ctx\.prReviewMcpEntry/);

  await read('scripts/dsh-plugin.mjs');
  assert.match(await read('skills/pr-review/SKILL.md'), /^name: pr-review$/m);

  const checkout = join(temp, 'source plugin');
  const checkoutLauncher = join(checkout, launcher);
  await mkdir(dirname(checkoutLauncher), { recursive: true });
  await copyFile(join(bundle, 'package.json'), join(checkout, 'package.json'));
  await copyFile(join(bundle, launcher), checkoutLauncher);

  // Use npm for the candidate itself. Dependencies resolve from the project's npm ci.
  const archive = await readFile(join(temp, packed.filename));
  let downloaded = false;
  registry = createServer((req, res) => {
    if (req.method === 'GET' && req.url === '/' + pkg.name) {
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({
        name: pkg.name,
        versions: {
          [pkg.version]: {
            name: pkg.name, version: pkg.version, bin: pkg.bin,
            dist: { integrity: packed.integrity, tarball: registryUrl + packed.filename },
          }
        },
        'dist-tags': { latest: pkg.version },
      }));
    } else if (req.method === 'GET' && req.url === '/' + packed.filename) {
      downloaded = true;
      res.end(archive);
    } else {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve, reject) => {
    registry.once('error', reject);
    registry.listen(0, '127.0.0.1', resolve);
  });
  const registryUrl = 'http://127.0.0.1:' + registry.address().port + '/';

  const home = join(temp, 'home');
  await mkdir(home);
  const client = new Client({ name: 'pr-review-packaged-plugin-check', version: '1' });
  const transportEnv = {
    HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
    npm_config_registry: registryUrl,
    npm_config_cache: join(temp, 'npm-cache'),
    npm_config_audit: 'false',
    GITHUB_PERSONAL_ACCESS_TOKEN: 'offline-test-placeholder',
  };
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: codexServer.args,
    cwd: join(checkout, codexServer.cwd),
    env: transportEnv,
  });
  try {
    await client.connect(transport, { timeout: 5000 });
    assert.deepEqual(client.getServerVersion(), { name: 'pr', version: pkg.version });
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === 'pr_list_open_prs' && tool.annotations?.readOnlyHint));
    const result = await client.callTool({ name: 'pr_get_work_status', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent?.isActive, false);
    assert.ok(downloaded, 'Expected the launcher to use the packed npm artifact');
  } finally {
    await client.close();
  }
  const [extension] = pkg.omp.extensions;
  const { default: loadExtension } = await import(new URL(extension, pathToFileURL(join(bundle, 'package.json'))).href);
  const git = (cwd, ...args) => execFileSync('git', args, { ...options, cwd });
  const project = join(temp, 'current repository');
  await mkdir(project);
  git(project, 'init', '-b', 'main');
  git(project, 'remote', 'add', 'origin', 'https://github.com/fixture/red-without-discussion.git');
  const fixture = new URL('./mcp-fixtures/github.mjs', import.meta.url).href;
  const run = promisify(execFile);
  let command;
  const displays = [];
  const prompts = [];
  const installedTools = ['pr_get', 'pr_summary', 'pr_claim_work', 'pr_resolve', 'pr_report_progress'];
  loadExtension({
    registerCommand(name, value) { assert.equal(name, 'pr'); command = value; },
    sendMessage(message) { displays.push(message); },
    sendUserMessage(text) { prompts.push(text); },
    getAllTools() {
      return [
        { mcpServerName: 'pr', mcpToolName: 'pr_report_progress', name: 'mcp__pr__pr_report_progress' },
        ...installedTools.map(name => ({ mcpServerName: 'pr-review-mcp:pr', mcpToolName: name, name: `installed_${name}` })),
      ];
    },
    async exec(_, args, { cwd, timeout }) {
      const { stdout } = await run(process.execPath, [checkoutLauncher, ...args.slice(1)], {
        ...options, cwd, timeout, env: { ...process.env, ...transportEnv, NODE_OPTIONS: `--import=${fixture}` },
      });
      return { stdout, code: 0 };
    },
  });
  async function display(args, ...patterns) {
    const priorPrompts = prompts.length;
    await command.handler(args, { cwd: project });
    assert.equal(prompts.length, priorPrompts, `/${commandName(args)} started a model turn`);
    const result = displays.pop();
    assert.equal(result?.excludeFromContext, true);
    for (const pattern of patterns) assert.match(result.content, pattern);
  }
  function commandName(args) { return args ? `pr ${args}` : 'pr'; }

  await display('', /Open PRs in fixture\/red-without-discussion/, /#7 \[draft\]/);
  for (const [repo, pattern] of [['parent', /No open PRs/], ['partial', /Queue incomplete[\s\S]*#11/], ['denied', /Queue unavailable/]]) {
    git(project, 'remote', 'set-url', 'origin', `https://github.com/fixture/${repo}.git`);
    await display('review', new RegExp(`fixture/${repo}`), pattern);
  }
  await display('review github.example/fixture/ci/pull/1', /Invalid \/pr arguments/);
  await display('help', /\/pr status <target>/);
  await display('status fixture/ci#1', /Review: 0 unresolved \/ 0 total/, /CI: success/, /build: success/);
  await display('status https://github.com/fixture/ci/pull/5', /CI: incomplete/, /build: success/);
  git(project, 'remote', 'set-url', 'origin', 'https://github.com/fixture/ci.git');
  for (const args of ['review 1', 'review fixture/ci#1', 'review https://github.com/fixture/ci/pull/1', '1']) {
    await command.handler(args, { cwd: project });
    assert.match(prompts.pop() ?? '', /Target:\*\* fixture\/ci#1/);
  }
  git(project, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'Fixture');
  git(project, 'switch', '-c', 'feature');
  await display('review Fixture/CI#2', /Branch Protection: PR Mismatch/, /Cannot process \*\*PR #2\*\*/);
  await command.handler('', { cwd: project });
  const prompt = prompts.pop() ?? '';
  assert.match(prompt, /Target:\*\* fixture\/ci#1 \(auto-detected from branch `feature`\)/);
  for (const name of ['pr_get', 'pr_claim_work', 'pr_resolve', 'pr_report_progress']) {
    assert.ok(prompt.includes(`installed_${name}`));
  }
  assert.doesNotMatch(prompt, /mcp__pr__/);
  installedTools.pop();
  await display('review 1', /plugin tools are unavailable \(pr_report_progress\)/);
  assert.equal(displays.length, 0);
  console.log(`Packaged ${pkg.name}@${pkg.version}: native manifest launcher, read-only MCP, and /pr routes passed.`);
} finally {
  if (registry?.listening) await new Promise(resolve => registry.close(resolve));
  await rm(temp, { recursive: true, force: true });
  if (created) {
    for (const directory of created === scratch ? [scratch] : [scratch, dirname(scratch)]) {
      try {
        await rmdir(directory);
      } catch (error) {
        if (!['ENOTEMPTY', 'EEXIST', 'ENOENT'].includes(error.code)) throw error;
      }
    }
  }
}
