import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { ConfigError } from './config.ts';

// Run inside the plugin's own uvx environment. Both cache writes and the
// merge of cached or fresh shell values use this predicate in Ouroboros 0.65.7.
const bootstrap = `import sys
from ouroboros.cli.commands import mcp
from ouroboros.cli.entrypoint import main
allowed = mcp._shell_env_key_allowed
def session_allowed(key):
    return not key.startswith("ANTHROPIC_") and allowed(key)
mcp._shell_env_key_allowed = session_allowed
sys.argv[0] = "ouroboros"
main()`;

const prefix = ['--isolated', '--python', '>=3.12', '--from', 'ouroboros-ai[mcp]'];
const original = [...prefix, 'ouroboros', 'mcp', 'serve'];
const protectedArgs = [...prefix, 'python', '-I', '-c', bootstrap, 'mcp', 'serve'];

export function configureOuroboros(path: string, action: string): string {
  if (!['enable', 'disable', 'status'].includes(action)) throw new ConfigError('Expected enable, disable or status');
  const stat = lstatSync(path);
  if (!stat.isFile()) throw new ConfigError('Expected a regular Ouroboros .mcp.json file');
  const config = JSON.parse(readFileSync(path, 'utf8'));
  const server = config?.mcpServers?.ouroboros;
  const args = server?.args;
  const matches = (pattern: string[]) => Array.isArray(args) && pattern.every((value, i) => args[i] === value);
  const enabled = matches(protectedArgs);
  if (server?.command !== 'uvx' || (!enabled && !matches(original))) {
    throw new ConfigError('Unsupported Ouroboros MCP command. Check the plugin version and configuration.');
  }
  if (action === 'status' || enabled === (action === 'enable')) return enabled ? 'enabled' : 'disabled';
  args.splice(0, enabled ? protectedArgs.length : original.length, ...(enabled ? original : protectedArgs));
  const temporary = path + '.' + randomUUID();
  writeFileSync(temporary, JSON.stringify(config, null, 2) + '\n', { flag: 'wx', mode: stat.mode & 0o777 });
  renameSync(temporary, path);
  return action === 'enable' ? 'enabled' : 'disabled';
}
