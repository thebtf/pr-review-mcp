import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, rmdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const entry = fileURLToPath(new URL('../dist/index.js', import.meta.url));
const scratchRoot = fileURLToPath(new URL('../.work/tmp', import.meta.url));
const toolName = 'pr_get_work_status';
const requestOptions = { timeout: 5000 };
const firstCreated = await mkdir(scratchRoot, { recursive: true });
let home;

try {
  home = await mkdtemp(join(scratchRoot, 'mcp-consumer-'));
  const client = new Client({ name: 'pr-review-mcp-consumer-check', version: '1.0.0' });
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    cwd: home,
    env: {
      HOME: home,
      USERPROFILE: home,
      TMPDIR: home,
      TEMP: home,
      TMP: home,
      GITHUB_PERSONAL_ACCESS_TOKEN: 'offline-test-placeholder',
    },
  });

  try {
    await client.connect(transport, requestOptions);
    assert.equal(client.getServerVersion()?.name, 'pr');

    const { tools } = await client.listTools({}, requestOptions);
    const tool = tools.find(({ name }) => name === toolName);
    assert.equal(tool?.annotations?.readOnlyHint, true, `Expected read-only tool ${toolName}`);

    const result = await client.callTool({ name: toolName, arguments: {} }, undefined, requestOptions);
    assert.notEqual(result.isError, true, `${toolName} returned a tool error`);
    assert.deepEqual(result.structuredContent, {
      isActive: false,
      runAge: null,
      pendingAgents: [],
      reviewedAgents: [],
      isFullyComplete: false,
    });
  } finally {
    await client.close();
  }
} finally {
  if (home) await rm(home, { recursive: true, force: true });
  if (firstCreated) {
    const created = firstCreated === scratchRoot ? [scratchRoot] : [scratchRoot, dirname(scratchRoot)];
    for (const directory of created) {
      try {
        await rmdir(directory);
      } catch (error) {
        if (error.code !== 'ENOTEMPTY' && error.code !== 'EEXIST' && error.code !== 'ENOENT') throw error;
      }
    }
  }
}

console.log('MCP consumer check passed: initialized, discovered and called pr_get_work_status over stdio.');
