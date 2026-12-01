import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const scratch = join(root, '.work', 'tmp');
const created = await mkdir(scratch, { recursive: true });
const temp = await mkdtemp(join(scratch, 'pr-review plugin-'));
const options = { cwd: root, encoding: 'utf8', windowsHide: true };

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

  const { apply } = await import(pathToFileURL(join(bundle, 'scripts', 'dsh-plugin.mjs')));
  const services = new Map();
  const skills = [];
  await apply({ skills: { register: skill => skills.push(skill) }, provide: (name, value) => services.set(name, value) });
  const [skill] = skills;
  const skillMarkdown = await read('skills/pr-review/SKILL.md');
  assert.equal(skill.name, 'pr-review');
  assert.ok(skillMarkdown.endsWith(skill.content));
  assert.equal(services.get('prReviewMcpEntry'), join(bundle, pkg.bin[pkg.name]));
  const home = join(temp, 'home');
  await mkdir(home);
  const client = new Client({ name: 'pr-review-packaged-plugin-check', version: '1' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [services.get('prReviewMcpEntry')],
    cwd: home,
    env: {
      HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
      GITHUB_PERSONAL_ACCESS_TOKEN: 'offline-test-placeholder'
    },
  });
  try {
    await client.connect(transport, { timeout: 5000 });
    assert.equal(client.getServerVersion()?.name, 'pr');
    const { tools } = await client.listTools();
    assert.ok(tools.some(tool => tool.name === 'pr_list_open_prs' && tool.annotations?.readOnlyHint));
    const result = await client.callTool({ name: 'pr_get_work_status', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent?.isActive, false);
  } finally {
    await client.close();
  }
  console.log(`Packaged ${pkg.name}@${pkg.version}: manifests, shared skill and read-only MCP call passed.`);
} finally {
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
