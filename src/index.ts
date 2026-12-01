#!/usr/bin/env node
/**
 * PR Review MCP Server Entry Point
 *
 * GraphQL-based PR review processing with:
 * - Cursor pagination (zero comments missed)
 * - 4-layer AI prompt extraction
 * - Circuit breaker + rate limiting
 * - Automated workflow prompt
 *
 * Transport modes:
 * - stdio (default): for CLI integrations (Claude Code, MCP Inspector)
 * - --http [port]: StreamableHTTP server on specified port (default: 3000)
 */

import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const arg = process.argv[2];
if (arg === '--version' || arg === '-v' || arg === '-V') {
  console.log(`pr-review-mcp v${pkg.version}`);
  process.exit(0);
}

if (arg === '--omp-command') {
  const { runOmpCommand } = await import('./omp/command.js');
  try {
    const command = Buffer.from(process.argv[3] ?? '', 'base64url').toString('utf8');
    console.log(JSON.stringify(await runOmpCommand(command)));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
} else {
  const port = process.argv[3];
  const mode = arg === '--http' ? 'http' : 'stdio';
  const httpPort = mode === 'http' && port && /^\d+$/.test(port) ? parseInt(port, 10) : 3000;
  const { PRReviewMCPServer } = await import('./server.js');
  const server = new PRReviewMCPServer();
  server.run({ mode, port: httpPort }).catch(console.error);
}
