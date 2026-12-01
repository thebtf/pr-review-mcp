import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, rmdir } from 'node:fs/promises';
import { createServer } from 'node:http';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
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
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: codexServer.args,
    cwd: join(checkout, codexServer.cwd),
    env: {
      HOME: home, USERPROFILE: home, TEMP: home, TMP: home, TMPDIR: home,
      npm_config_registry: registryUrl,
      npm_config_cache: join(temp, 'npm-cache'),
      npm_config_audit: 'false',
      GITHUB_PERSONAL_ACCESS_TOKEN: 'offline-test-placeholder'
    },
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
  console.log(`Packaged ${pkg.name}@${pkg.version}: native manifest launcher and read-only MCP call passed.`);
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
