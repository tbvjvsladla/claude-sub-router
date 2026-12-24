import { renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline/promises';
import { parseArgs } from 'node:util';
import { parseDocument } from 'yaml';
import { ConfigError, isObject, LOCAL_FILE, loadRegistry, localBaseUrl, parseProfiles, readLocalFile } from './config.ts';
import type { LocalProfile } from './config.ts';
import { startRouter } from './service.ts';
import { loadModelPolicy } from './subagents.ts';

const actions = ['list', 'add', 'edit', 'remove', 'discover', 'test', 'validate', 'apply'];
const help = `claude-sub-router local-model [command]
  list | validate | apply
  add local-ID --url URL --model MODEL [--name LABEL] [--context TOKENS]
  edit local-ID [--url URL] [--model MODEL] [--name LABEL] [--context TOKENS]
  remove local-ID
  discover URL
  test local-ID
Without a command, open the menu. Apply restarts the router.
Only unauthenticated Anthropic Messages endpoints are supported.`;

async function request(base: string, path: string, body?: object): Promise<unknown> {
  const url = localBaseUrl(base) + '/v1/' + path;
  try {
    const response = await fetch(url, {
      method: body ? 'POST' : 'GET', redirect: 'error', signal: AbortSignal.timeout(body ? 90000 : 10000),
      headers: { 'content-type': 'application/json', 'anthropic-version': '2023-06-01' },
      body: body && JSON.stringify(body),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ConfigError(`${path}: HTTP ${response.status}`);
    }
    return await response.json();
  } catch (error) {
    if (error instanceof ConfigError) throw error;
    throw new ConfigError(`${path}: connection failed, timed out or invalid JSON`);
  }
}

async function discover(url: string): Promise<void> {
  const result = await request(url, 'models');
  if (!isObject(result) || !Array.isArray(result.data)) throw new ConfigError('Expected a model list');
  console.log(JSON.stringify(result.data.filter(isObject).map(model => ({ id: model.id, context: model.max_model_len })), null, 2));
}

async function testProfile(profile: LocalProfile): Promise<void> {
  const result = await request(profile.base_url, 'messages', {
    model: profile.upstream_model, max_tokens: 512, messages: [{ role: 'user', content: 'Reply only OK' }],
  });
  if (!isObject(result) || !Array.isArray(result.content) || !result.content.some(block =>
    isObject(block) && block.type === 'text' && typeof block.text === 'string' && block.text.trim())) {
    throw new ConfigError('No Messages text response');
  }
  console.log(profile.id, 'Messages OK');
}

function validate(source: string) {
  const registry = loadRegistry(undefined, source);
  loadModelPolicy(registry, { path: process.env.CLAUDE_SUB_SUBAGENT_CONFIG });
  return registry;
}

export function updateProfiles(source: string, action: string, id: string, changes: Partial<LocalProfile>): string {
  const profiles = parseProfiles(source);
  const index = profiles.findIndex(profile => profile.id === id);
  const doc = parseDocument(source.trim() ? source : 'profiles: []');
  if (action === 'add') {
    if (index >= 0) throw new ConfigError('Local ID already exists');
    doc.addIn(['profiles'], { id, ...changes });
  } else {
    if (index < 0) throw new ConfigError('Unknown local ID');
    if (action === 'remove') doc.deleteIn(['profiles', index]);
    else if (action === 'edit') {
      for (const [key, value] of Object.entries(changes)) doc.setIn(['profiles', index, key], value);
    } else throw new ConfigError('Unknown operation');
  }
  const next = doc.toString({ collectionStyle: 'block' });
  validate(next);
  return next;
}

function save(source: string, next: string): void {
  const temp = LOCAL_FILE + '.tmp';
  writeFileSync(temp, next, { mode: 0o600, flag: 'wx' });
  try {
    if (source !== readLocalFile()) throw new ConfigError('Config changed, retry');
    renameSync(temp, LOCAL_FILE);
  } catch (error) {
    unlinkSync(temp);
    throw error;
  }
  console.log('Saved. Run claude-sub-router local-model apply when idle, then open a new session.');
}

export async function localModel(args: string[]): Promise<void> {
  if (args.includes('--help') || args[0] === 'help') { console.log(help); return; }
  const source = readLocalFile();
  const profiles = parseProfiles(source);
  const menu = !args.length;
  const rl = menu || args.length === 1 && ['add', 'edit', 'remove', 'test', 'discover'].includes(args[0]!)
    ? createInterface({ input: process.stdin, output: process.stdout }) : undefined;
  const ask = async (label: string, fallback = '') => {
    if (!rl || !process.stdin.isTTY) throw new ConfigError(help);
    return (await rl.question(label + (fallback ? ` [${fallback}]` : '') + ': ')).trim() || fallback;
  };
  try {
    if (menu) {
      console.log(actions.map((name, index) => `${index + 1}. ${name}`).join('\n'));
      const answer = await ask('Action (Enter to cancel)');
      if (!answer) return;
      args = [actions[Number(answer) - 1] ?? answer];
    }
    const action = args[0]!;
    if (!actions.includes(action)) throw new ConfigError(help);
    if (['list', 'validate', 'apply'].includes(action)) {
      if (args.length !== 1) throw new ConfigError(help);
      if (action === 'list') { console.log(JSON.stringify(profiles, null, 2)); return; }
      const registry = validate(source);
      if (action === 'validate') { console.log('Valid profiles:', profiles.length); return; }
      if (menu && await ask('Restart router now? (y/N)') !== 'y') return;
      await startRouter(registry, true);
      console.log('Router ready. Open a new claude-sub session.');
      return;
    }
    if (action === 'discover') {
      if (args.length > 2) throw new ConfigError(help);
      return await discover(args[1] ?? await ask('URL'));
    }
    if (rl && action !== 'add') console.log(profiles.map(profile => profile.id).join('\n'));
    const id = args[1] ?? await ask('ID (local-...)');
    const current = profiles.find(profile => profile.id === id);
    if (action !== 'add' && !current) throw new ConfigError('Unknown local ID');
    if (action === 'test' || action === 'remove') {
      if (args.length > 2) throw new ConfigError(help);
      if (action === 'test') return await testProfile(current!);
      if (rl && await ask(`Remove ${id}? (y/N)`) !== 'y') return;
      save(source, updateProfiles(source, action, id, {}));
      return;
    }
    const changes: Partial<LocalProfile> = {};
    if (rl) {
      const url = await ask('URL', current?.base_url);
      changes.base_url = localBaseUrl(url);
      if (await ask('Discover models? (Y/n)') !== 'n') {
        try { await discover(url); } catch { console.log('Discovery unavailable. Enter model manually.'); }
      }
      changes.upstream_model = await ask('Served model', current?.upstream_model);
      const name = await ask('Display name', current?.display_name);
      const context = await ask('Context tokens', String(current?.context_window ?? ''));
      if (name) changes.display_name = name;
      if (context) changes.context_window = Number(context);
    } else {
      const { values } = parseArgs({ args: args.slice(2), options: {
        url: { type: 'string' }, model: { type: 'string' }, name: { type: 'string' }, context: { type: 'string' },
      } });
      if (values.url !== undefined) changes.base_url = localBaseUrl(values.url);
      if (values.model !== undefined) changes.upstream_model = values.model;
      if (values.name !== undefined) changes.display_name = values.name;
      if (values.context !== undefined) changes.context_window = Number(values.context);
      if (!Object.keys(changes).length) throw new ConfigError(help);
    }
    const next = updateProfiles(source, action, id, changes);
    if (rl && await ask('Save? (y/N)') !== 'y') return;
    save(source, next);
  } finally {
    rl?.close();
  }
}
