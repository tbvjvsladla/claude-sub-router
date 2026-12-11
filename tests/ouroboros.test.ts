import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { configureOuroboros } from '../src/ouroboros.ts';

test('Ouroboros isolation preserves plugin options, filters shell keys and reverses cleanly', t => {
  const dir = mkdtempSync(join(tmpdir(), 'router-ooo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, '.mcp.json');
  const args = ['--isolated', '--python', '>=3.12', '--from', 'ouroboros-ai[mcp]', 'ouroboros', 'mcp', 'serve', '--runtime', 'claude-cli'];
  const config = { mcpServers: { ouroboros: { command: 'uvx', args }, other: { command: 'other' } } };
  writeFileSync(path, JSON.stringify(config));
  const read = () => JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(configureOuroboros(path, 'status'), 'disabled');
  assert.equal(configureOuroboros(path, 'enable'), 'enabled');
  const enabled = read();
  assert.deepEqual(enabled.mcpServers.other, config.mcpServers.other);
  configureOuroboros(path, 'enable');
  assert.deepEqual(read(), enabled);
  const launch = enabled.mcpServers.ouroboros.args;
  assert.deepEqual(launch.slice(0, 8), [...args.slice(0, 5), 'python', '-I', '-c']);
  assert.deepEqual(launch.slice(9), args.slice(6));
  execFileSync('python3', ['-I', '-c', `
import sys, types
mcp = types.SimpleNamespace(_shell_env_key_allowed=lambda k: k != "DENIED")
sys.modules["ouroboros.cli.commands"] = types.SimpleNamespace(mcp=mcp)
def check():
    assert sys.argv == ["ouroboros", "mcp", "serve", "--runtime", "claude-cli"]
    allowed = mcp._shell_env_key_allowed
    for name in ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "ANTHROPIC_AUTH_TOKEN", "DENIED"]:
        assert not allowed(name)
    assert allowed("OTHER_API_KEY")
sys.modules["ouroboros.cli.entrypoint"] = types.SimpleNamespace(main=check)
${launch[8]}
`, ...launch.slice(9)]);
  assert.equal(configureOuroboros(path, 'disable'), 'disabled');
  assert.deepEqual(read(), config);
  config.mcpServers.ouroboros.command = 'custom';
  writeFileSync(path, JSON.stringify(config));
  assert.throws(() => configureOuroboros(path, 'enable'), /Unsupported/);
  assert.deepEqual(read(), config);
});
