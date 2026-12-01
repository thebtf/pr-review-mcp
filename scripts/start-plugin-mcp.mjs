import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const { name, version } = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
// Some hosts start in the source plugin directory, whose own npm bin has not been built.
const prefix = fileURLToPath(new URL('.', import.meta.url));
const args = ['--yes', '--prefix', prefix, '--package=' + name + '@' + version, '--', name, ...process.argv.slice(2)];
let command = 'npx';

if (process.platform === 'win32') {
  // A Windows MCP host launching Node does not need to interpret npm's .cmd shim.
  const npx = [dirname(process.execPath), ...(process.env.PATH ?? '').split(delimiter)]
    .filter(Boolean)
    .map(dir => join(dir, 'node_modules', 'npm', 'bin', 'npx-cli.js'))
    .find(existsSync);
  if (!npx) {
    console.error('PR Review requires the npm CLI on PATH. Install Node.js with npm and restart the host.');
    process.exit(1);
  }
  command = process.execPath;
  args.unshift(npx);
}

const child = spawn(command, args, { stdio: 'inherit', windowsHide: true });
child.on('error', error => {
  console.error('PR Review could not start: ' + error.message);
  process.exitCode = 1;
});
child.on('exit', code => { process.exitCode = code ?? 1; });
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => child.kill(signal));
}
