import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { stringify } from 'yaml';
import { ConfigError, getDefaultModel, isObject, loadRegistry, REASONING_LEVELS, validateReasoning } from '../src/config.ts';
import type { Model } from '../src/config.ts';
import { buildSettings } from '../src/settings.ts';
import { buildLaunchConfig } from '../src/launcher.ts';
import { applyReasoning, responseHeaders, upstreamHeaders } from '../src/proxy.ts';

const fixture = () => ({ provider: { id: 'test', name: 'Test', protocol: 'anthropic', base_url: 'https://example.test', api_key_env: 'TEST_API_KEY' }, models: [{ id: 'test-model', upstream_model: 'upstream', display_name: 'Test', default: true }] });
function registryFor(value: unknown) {
  const directory = mkdtempSync(join(tmpdir(), 'claude-sub-config-'));
  try { writeFileSync(join(directory, 'test.yaml'), stringify(value)); return loadRegistry(directory); }
  finally { rmSync(directory, { recursive: true, force: true }); }
}

test('registry preserves the existing providers, defaults and YAML aliases', () => {
  const registry = loadRegistry();
  assert.equal(getDefaultModel(registry), 'claude-sonnet-5-5');
  const kimi = registry.get('kimi-k3.1-pro');
  assert.ok(kimi);
  assert.equal(kimi.model.upstream_model, 'k3.1-pro');
  assert.equal(kimi.model.display_name, 'Kimi K3.1 Pro');
  assert.deepEqual(kimi.model.context, { window: 1048576, auto_compact_threshold: 800000 });
  assert.deepEqual(kimi.model.reasoning?.mapping, { none: { action: 'error' }, low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' });
  const flash = registry.get('kimi-k3.2-flash');
  assert.ok(flash);
  assert.equal(flash.provider.id, 'kimi');
  assert.equal(flash.model.upstream_model, 'k3.2-flash');
  assert.equal(flash.model.display_name, 'Kimi K3.2 Flash');
  assert.deepEqual(flash.model.context, { window: 1048576, auto_compact_threshold: 800000 });
  assert.deepEqual(flash.model.reasoning, kimi.model.reasoning);
  assert.equal(registry.has('kimi-k3'), false);
  assert.deepEqual(registry.get('deepseek-pro')?.model.reasoning, registry.get('deepseek-flash')?.model.reasoning);
  assert.equal(registry.get('deepseek-pro')?.model.reasoning?.mapping?.xhigh, 'high');
  const minimax = registry.get('minimax-m3')!;
  assert.equal(minimax.provider.base_url, 'https://api.minimax.io/anthropic');
  assert.equal(minimax.provider.api_key_env, 'MINIMAX_API_KEY');
  assert.equal(minimax.model.upstream_model, 'MiniMax-M3');
  assert.deepEqual(minimax.model.context, { window: 1000000, auto_compact_threshold: 800000 });
  assert.equal(minimax.model.reasoning?.mode, 'map');
  assert.deepEqual(minimax.model.reasoning?.mapping?.none, { action: 'disable' });
  for (const level of REASONING_LEVELS.slice(1)) assert.deepEqual(minimax.model.reasoning?.mapping?.[level], { action: 'omit' });
});

test('OpenRouter GPT models share positive efforts but declare different none support', () => {
  const registry = loadRegistry();
  for (const id of ['O_gpt-6.1-sol', 'O_gpt-6-luna']) {
    const entry = registry.get(id)!;
    assert.equal(entry.provider.id, 'openrouter-openai');
    assert.equal(entry.provider.protocol, 'anthropic');
    assert.equal(entry.provider.base_url, 'https://openrouter.ai/api');
    assert.equal(entry.provider.api_key_env, 'C_OPENROUTER_API_KEY');
    assert.equal(entry.provider.api_key_header, 'authorization');
    assert.equal(entry.model.upstream_model, `openai/${id.slice(2)}`);
    assert.deepEqual(entry.model.context, { window: 900000, auto_compact_threshold: 800000 });
    assert.equal(entry.model.reasoning?.mode, 'map');
    assert.deepEqual(entry.model.reasoning?.mapping, { none: id === 'O_gpt-6-luna' ? { action: 'disable' } : { action: 'error' }, low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' });
    assert.equal(entry.model.reasoning?.unsupported_level, 'error');
  }
  assert.deepEqual(registry.get('claude-sonnet-5-5')?.model.reasoning?.mapping?.none, { action: 'error' });
  for (const id of ['deepseek-pro', 'deepseek-flash']) assert.deepEqual(registry.get(id)?.model.reasoning?.mapping?.none, { action: 'disable' });
});

test('MiniMax M4 and M3.1 Flash preserve positive efforts and reject thinking off', () => {
  const registry = loadRegistry();
  const cases = [
    { id: 'minimax-m4', upstream: 'MiniMax-M4', autoCompactWindow: 524_288 },
    { id: 'minimax-m3.1-flash', upstream: 'MiniMax-M3.1-Flash', autoCompactWindow: 800_000 },
  ];
  for (const { id, upstream, autoCompactWindow } of cases) {
    const entry = registry.get(id);
    assert.ok(entry);
    const { provider, model } = entry;
    assert.equal(provider.base_url, 'https://api.minimax.io/anthropic');
    assert.equal(provider.api_key_env, 'MINIMAX_API_KEY');
    assert.equal(model.upstream_model, upstream);
    assert.deepEqual(model.context, { window: 1_000_000, auto_compact_threshold: autoCompactWindow });
    for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
      const body = { output_config: { effort }, thinking: { type: 'adaptive' } };
      assert.deepEqual(applyReasoning(body, model), body);
      assert.throws(() => applyReasoning({ ...body, thinking: { type: 'disabled' } }, model), /does not support reasoning effort: none/);
    }
    assert.deepEqual(applyReasoning({}, model), {});
    assert.throws(() => applyReasoning({ output_config: { effort: 'none' } }, model), /does not support reasoning effort: none/);
  }
});

test('Z.ai models share Coding Plan settings and require reasoning', () => {
  const registry = loadRegistry();
  const settings = buildSettings({}, registry);
  const models = [...registry.values()].filter(entry => entry.provider.id === 'zai');
  assert.deepEqual(models.map(entry => entry.model.id), ['glm-5.4', 'glm-5.3-flash']);
  assert.ok(isObject(settings.modelSettings));
  for (const entry of models) {
    const id = entry.model.id;
    assert.equal(entry.provider.base_url, 'https://api.z.ai/api/anthropic');
    assert.equal(entry.provider.api_key_env, 'ZAI_API_KEY');
    assert.equal(entry.provider.api_key_header, 'authorization');
    assert.equal(entry.model.upstream_model, id);
    assert.deepEqual(entry.model.context, { window: 1000000, auto_compact_threshold: 800000 });
    assert.ok(entry.model.reasoning);
    assert.deepEqual(entry.model.reasoning.mapping, { none: { action: 'error' }, low: 'low', medium: 'high', high: 'high', xhigh: 'max', max: 'max' });
    assert.deepEqual(settings.modelSettings[id], { autoCompactWindow: 800000 });
  }
});

test('registry rejects duplicates, unknown fields and invalid types', () => {
  for (const modify of [
    (value: ReturnType<typeof fixture>) => value.models.push(value.models[0]!),
    (value: ReturnType<typeof fixture>) => Object.assign(value.models[0]!, { default: 'true' }),
    (value: ReturnType<typeof fixture>) => Object.assign(value.provider, { unexpected: true }),
    (value: ReturnType<typeof fixture>) => Object.assign(value.provider, { api_key_header: 'cookie' }),
    (value: ReturnType<typeof fixture>) => Object.assign(value.models[0]!, { context: { window: 10, auto_compact_threshold: 11 } }),
    (value: ReturnType<typeof fixture>) => Object.assign(value.provider, { base_url: 'https://secret@example.test' }),
  ]) {
    const value = fixture(); modify(value); assert.throws(() => registryFor(value), ConfigError);
  }
  const multiple = fixture(); multiple.models.push({ ...multiple.models[0]!, id: 'another' });
  assert.throws(() => registryFor(multiple), /Multiple default/);
});

test('YAML duplicate keys, malformed input, empty directories and duplicate provider IDs fail', () => {
  const directory = mkdtempSync(join(tmpdir(), 'claude-sub-yaml-'));
  try {
    assert.throws(() => loadRegistry(directory), /No provider/);
    writeFileSync(join(directory, 'bad.yaml'), 'provider: 1\nprovider: 2\nmodels: []');
    assert.throws(() => loadRegistry(directory), /valid YAML/);
    writeFileSync(join(directory, 'bad.yaml'), stringify(fixture()));
    writeFileSync(join(directory, 'other.yaml'), stringify(fixture()));
    assert.throws(() => loadRegistry(directory), /duplicate provider/);
  } finally { rmSync(directory, { recursive: true, force: true }); }
});

test('subscription configuration cannot use provider keys or another upstream', () => {
  const value = fixture();
  Object.assign(value.provider, { auth: 'claude_subscription', base_url: 'https://api.anthropic.com' });
  assert.throws(() => registryFor(value), /subscription auth/);
  delete (value.provider as { api_key_env?: string }).api_key_env;
  assert.equal(registryFor(value).size, 1);
  Object.assign(value.provider, { api_key_header: 'authorization' });
  assert.throws(() => registryFor(value), /subscription auth/);
  delete (value.provider as { api_key_header?: string }).api_key_header;
  value.provider.base_url = 'https://example.test';
  assert.throws(() => registryFor(value), /subscription auth/);
});

test('native Claude authentication requires the official upstream and the Anthropic key name', () => {
  const value = fixture();
  Object.assign(value.provider, { auth: 'claude_native', base_url: 'https://api.anthropic.com', api_key_env: 'ANTHROPIC_API_KEY' });
  assert.equal(registryFor(value).size, 1);
  for (const invalid of [{ base_url: 'https://example.test' }, { api_key_env: 'OTHER_API_KEY' }, { api_key_header: 'authorization' }]) {
    assert.throws(() => registryFor({ ...value, provider: { ...value.provider, ...invalid } }), /native auth/);
  }
  const { api_key_env: _key, ...provider } = value.provider;
  assert.throws(() => registryFor({ ...value, provider }), /native auth/);
});

test('reasoning maps every configured effort without mutating other fields', () => {
  for (const entry of loadRegistry().values()) {
    for (const [effort, expected] of Object.entries(entry.model.reasoning?.mapping ?? {})) {
      const body = { output_config: { effort, format: { type: 'json_schema' } }, thinking: { type: 'adaptive' }, tools: [{ name: 'Read' }] };
      const original = structuredClone(body);
      if (typeof expected === 'string') {
        assert.deepEqual(applyReasoning(body, entry.model), { ...original, output_config: { ...original.output_config, effort: expected } });
      } else if (expected.action === 'error') {
        assert.throws(() => applyReasoning(body, entry.model), /does not support reasoning effort/);
      } else {
        assert.deepEqual(applyReasoning(body, entry.model), { ...original, output_config: { format: { type: 'json_schema' } }, thinking: expected.action === 'disable' ? { type: 'disabled' } : original.thinking });
      }
      assert.deepEqual(body, original);
    }
    if (entry.model.reasoning?.mode === 'map') {
      assert.throws(() => applyReasoning({ output_config: { effort: 'invalid' } }, entry.model), /No reasoning mapping/);
      for (const effort of ['toString', 'constructor', '__proto__']) assert.throws(() => applyReasoning({ output_config: { effort } }, entry.model), /No reasoning mapping/);
      assert.throws(() => applyReasoning({ output_config: [] }, entry.model), /must be an object/);
      assert.throws(() => applyReasoning({ output_config: { effort: 4 } }, entry.model), /must be a string/);
      const invalid = structuredClone(entry.model.reasoning);
      Object.assign(invalid.mapping!, { low: null });
      assert.throws(() => validateReasoning(invalid, 'test'), /non-empty string/);
    }
  }
});

test('map configurations require exactly the six common levels and explicit valid actions', () => {
  assert.deepEqual(REASONING_LEVELS, ['none', 'low', 'medium', 'high', 'xhigh', 'max']);
  const reasoning = loadRegistry().get('O_gpt-6-luna')!.model.reasoning!;
  for (const level of REASONING_LEVELS) {
    const incomplete = structuredClone(reasoning);
    delete incomplete.mapping![level];
    assert.throws(() => validateReasoning(incomplete, 'test'), new RegExp(`missing level ${level}`));
  }
  for (const invalid of [null, '', [], 4, {}, { action: 'unknown' }, { action: 'disable', unexpected: true }]) {
    assert.throws(() => validateReasoning({ ...reasoning, mapping: { ...reasoning.mapping, none: invalid } }, 'test'), ConfigError);
  }
  assert.throws(() => validateReasoning({ ...reasoning, mapping: { ...reasoning.mapping, minimal: 'low' } }, 'test'), /unknown level minimal/);
  assert.throws(() => validateReasoning({ ...reasoning, mapping: { ...reasoning.mapping, low: { action: 'disable' } } }, 'test'), /disable is only valid for none/);
});

test('thinking off normalizes to none even with a stale positive effort or no output_config', () => {
  const registry = loadRegistry(undefined, '');
  for (const { model } of registry.values()) {
    for (const effort of [...REASONING_LEVELS, null, undefined]) {
      const body = { output_config: { effort, format: { type: 'json_schema' } }, thinking: { type: 'disabled' }, messages: [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'FAKE', signature: 'FAKE' }] }], tools: [{ name: 'Read' }] };
      const original = structuredClone(body);
      const unsupported = ['O_gpt-6.1-sol', 'O_gpt-6.2-sol', 'O_claude-opus-5.5', 'O_claude-sonnet-5.5', 'O_gemini-4-carbon', 'O_gemini-4-neon', 'O_gemini-4-hydrogen', 'claude-sonnet-5-5', 'minimax-m4', 'minimax-m3.1-flash', 'kimi-k3.1-pro', 'kimi-k3.2-flash', 'glm-5.4', 'glm-5.3-flash', 'muse-wonder-1.0'].includes(model.id);
      if (unsupported) {
        assert.throws(() => applyReasoning(body, model), /does not support reasoning effort: none/);
        assert.throws(() => applyReasoning({ thinking: { type: 'disabled' } }, model), /does not support reasoning effort: none/);
      } else if (model.reasoning?.mode === 'observe') {
        assert.deepEqual(applyReasoning(body, model), original);
      } else {
        const output_config = { format: { type: 'json_schema' } };
        assert.deepEqual(applyReasoning(body, model), { ...original, output_config });
        assert.deepEqual(applyReasoning({ thinking: { type: 'disabled' } }, model), { thinking: { type: 'disabled' } });
      }
      assert.deepEqual(body, original);
    }
    for (const body of [{}, { output_config: null }, { output_config: { format: { type: 'json_schema' } }, thinking: { type: 'adaptive' } }]) {
      assert.deepEqual(applyReasoning(body, model), body);
    }
  }
});

test('model picker groups providers in display order while preserving each provider’s YAML order', () => {
  const registry = loadRegistry(undefined, '');
  const settings = buildSettings({}, registry);
  const expected = [
    'claude-sonnet-5-5', 'deepseek-pro', 'deepseek-flash', 'kimi-k3.1-pro', 'kimi-k3.2-flash',
    'minimax-m4', 'minimax-m3.1-flash', 'minimax-m3', 'glm-5.4', 'glm-5.3-flash',
    'muse-wonder-1.0', 'qwen4-max', 'qwen3.8-max', 'qwen3.8-flash',
    'O_claude-opus-5.5', 'O_claude-sonnet-5.5', 'O_claude-haiku-5.5',
    'O_gpt-6.2-sol', 'O_gpt-6.1-terra', 'O_gpt-6-luna', 'O_gemini-4-carbon', 'O_gemini-4-neon',
    'O_gemini-4-hydrogen', 'O_gpt-6.1-sol',
  ];
  assert.deepEqual(settings.availableModels, expected);
  const openRouterIds = expected.filter(id => id.startsWith('O_'));
  assert.deepEqual([...registry.keys()].slice(-openRouterIds.length), openRouterIds);
  assert.equal(settings.model, 'claude-sonnet-5-5');
  const picker = settings.modelPicker as { options: { model: string; label: string }[] };
  assert.deepEqual(picker.options.map(option => option.model), expected);
  const muse = picker.options.find(option => option.model === 'muse-wonder-1.0');
  assert.ok(muse);
  assert.equal(muse.label, 'Muse Wonder');
});

test('settings and launcher preserve the native profile and apply routing only to the child', () => {
  const registry = loadRegistry();
  const existing = { unrelated: true, model: 'kimi-k3.1-pro', modelSettings: { 'kimi-k3.1-pro': { unrelated: 'keep' } } };
  const inherited = { PATH: '/usr/bin', ANTHROPIC_API_KEY: 'FAKE', ANTHROPIC_AUTH_TOKEN: 'FAKE', CLAUDE_CODE_OAUTH_TOKEN: 'FAKE', ANTHROPIC_CUSTOM_HEADERS: 'FAKE', LOCAL_ROUTER_TOKEN: 'FAKE', DEEPSEEK_API_KEY: 'FAKE', MINIMAX_API_KEY: 'FAKE', META_API_KEY: 'FAKE', QWEN_API_KEY: 'FAKE', OPENROUTER_API_KEY: 'FAKE', P_OPENROUTER_API_KEY: 'FAKE', C_OPENROUTER_API_KEY: 'FAKE' };
  const original = structuredClone({ existing, inherited });
  const { environment, settings } = buildLaunchConfig(registry, existing, inherited);
  assert.equal(settings.model, 'claude-sonnet-5-5');
  assert.equal(Object.hasOwn(environment, 'CLAUDE_CONFIG_DIR'), false);
  assert.equal(environment.ANTHROPIC_BASE_URL, 'http://127.0.0.1:18765');
  assert.equal(environment.ANTHROPIC_DEFAULT_MODEL, settings.model);
  assert.equal(environment.CLAUDE_CODE_MAX_CONTEXT_TOKENS, '900000');
  assert.equal(environment.ANTHROPIC_API_KEY, inherited.ANTHROPIC_API_KEY);
  assert.equal(environment.CLAUDE_CODE_OAUTH_TOKEN, inherited.CLAUDE_CODE_OAUTH_TOKEN);
  for (const name of Object.keys(inherited).filter(name => !['PATH', 'ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN'].includes(name))) assert.equal(environment[name], undefined);
  assert.deepEqual({ existing, inherited }, original);
  const modelSettings = settings.modelSettings as Record<string, Record<string, unknown>>;
  assert.equal(modelSettings['kimi-k3.1-pro']?.autoCompactWindow, 800000);
  assert.equal(modelSettings['kimi-k3.2-flash']?.autoCompactWindow, 800000);
  assert.equal(modelSettings['kimi-k3.1-pro']?.unrelated, 'keep');
  assert.equal(modelSettings['minimax-m4']?.autoCompactWindow, 524_288);
  assert.equal(modelSettings['minimax-m3']?.autoCompactWindow, 800000);
  assert.equal(modelSettings['O_gpt-6.1-sol']?.autoCompactWindow, 800000);
  assert.equal(modelSettings['O_gpt-6-luna']?.autoCompactWindow, 800000);
  assert.equal(modelSettings['claude-sonnet-5-5'], undefined);
  assert.throws(() => buildLaunchConfig(registry, { env: {} }, {}), /must not contain/);
  assert.throws(() => buildSettings({ modelPicker: [] }, registry), /must be objects/);
});

test('launcher follows an explicitly selected native profile without copying user settings', () => {
  const registry = loadRegistry();
  const inherited = { CLAUDE_CONFIG_DIR: '/custom/claude-profile', CLAUDE_CODE_PROJECT_DIR_NAME: 'shared-project' };
  const { environment, settings } = buildLaunchConfig(registry, {}, inherited);
  assert.equal(environment.CLAUDE_CONFIG_DIR, inherited.CLAUDE_CONFIG_DIR);
  assert.equal(environment.CLAUDE_CODE_PROJECT_DIR_NAME, inherited.CLAUDE_CODE_PROJECT_DIR_NAME);
  for (const key of ['enabledPlugins', 'statusLine', 'hooks', 'permissions']) assert.equal(Object.hasOwn(settings, key), false);
  assert.deepEqual(inherited, { CLAUDE_CONFIG_DIR: '/custom/claude-profile', CLAUDE_CODE_PROJECT_DIR_NAME: 'shared-project' });
});

test('M3 omits positive efforts, preserves thinking settings and explicitly disables for none', () => {
  const model = loadRegistry().get('minimax-m3')!.model;
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) {
    for (const thinking of [{ type: 'adaptive', display: 'updates' }, { type: 'disabled' }]) {
      const body = { output_config: { effort, format: { type: 'json_schema' } }, thinking, messages: [{ role: 'user', content: 'FAKE' }], tools: [{ name: 'Read' }] };
      const original = structuredClone(body);
      assert.deepEqual(applyReasoning(body, model), { ...original, output_config: { format: { type: 'json_schema' } } });
      assert.deepEqual(body, original);
      assert.deepEqual(applyReasoning({ output_config: { effort }, thinking }, model), { thinking });
    }
  }
  assert.deepEqual(applyReasoning({ thinking: { type: 'adaptive' } }, model), { thinking: { type: 'adaptive' } });
  assert.deepEqual(applyReasoning({}, model), {});
  assert.throws(() => applyReasoning({ output_config: [] }, model), /must be an object/);
  const body = { output_config: { effort: 'none' }, thinking: { type: 'adaptive', display: 'updates', budget_tokens: 8192 } };
  assert.deepEqual(applyReasoning(body, model), { thinking: { type: 'disabled' } });
  assert.equal(body.thinking.type, 'adaptive');
});

test('providers without effort controls can still omit every common level or observe requests', () => {
  const model: Model = { id: 'no-effort', upstream_model: 'no-effort', display_name: 'No effort', reasoning: { mode: 'omit', source: { effort: 'output_config.effort', thinking: 'thinking' } } };
  validateReasoning(model.reasoning, 'test');
  for (const effort of REASONING_LEVELS) {
    const body = { output_config: { effort, format: { type: 'json_schema' } }, thinking: { type: 'adaptive' } };
    assert.deepEqual(applyReasoning(body, model), { output_config: { format: { type: 'json_schema' } }, thinking: body.thinking });
    assert.deepEqual(applyReasoning({ output_config: { effort } }, model), {});
    assert.deepEqual(applyReasoning(body, { ...model, reasoning: { mode: 'observe' } }), body);
  }
  for (const extra of [{ mapping: { low: 'low' } }, { unsupported_level: 'error' }]) assert.throws(() => validateReasoning({ ...model.reasoning, ...extra }, 'test'), /omit must not define/);
});

test('authentication headers are split and response secrets are excluded', () => {
  const incoming = new Headers({ authorization: 'Bearer FAKE_OAUTH', 'x-router-token': 'FAKE_LOCAL', 'anthropic-beta': 'oauth-2025-04-20,test-feature', 'x-stainless-runtime': 'node' });
  for (const { provider } of loadRegistry().values()) {
    const headers = upstreamHeaders(incoming, provider, { [provider.api_key_env ?? '']: 'FAKE_PROVIDER_KEY' });
    assert.equal(headers.has('x-router-token'), false);
    if (provider.auth === 'none') {
      assert.deepEqual([...headers.keys()].sort(), ['anthropic-version', 'content-type']);
    } else if (provider.auth === 'claude_subscription' || provider.auth === 'claude_native') {
      assert.equal(headers.get('authorization'), 'Bearer FAKE_OAUTH');
      assert.equal(headers.has('x-api-key'), false);
      assert.equal(headers.get('x-stainless-runtime'), 'node');
      assert.throws(() => upstreamHeaders(new Headers(), provider, {}), /bearer authorization/);
    } else {
      if (provider.api_key_header === 'authorization') {
        assert.equal(headers.get('authorization'), 'Bearer FAKE_PROVIDER_KEY');
        assert.equal(headers.has('x-api-key'), false);
      } else {
        assert.equal(headers.has('authorization'), false);
        assert.equal(headers.get('x-api-key'), 'FAKE_PROVIDER_KEY');
      }
      assert.equal(headers.get('anthropic-beta'), 'test-feature');
      assert.throws(() => upstreamHeaders(incoming, provider, {}), /not configured/);
      assert.throws(() => upstreamHeaders(incoming, provider, { [provider.api_key_env!]: 'FAKE\nSECRET' }), /invalid header characters/);
    }
  }
  const headers = responseHeaders(new Headers({ 'content-type': 'application/json', 'retry-after': '7', 'request-id': 'fake-id', 'anthropic-ratelimit-unified-status': 'rejected', 'authorization': 'FAKE', 'set-cookie': 'FAKE', 'content-encoding': 'gzip', 'content-length': '999' }));
  assert.deepEqual(Object.keys(headers).sort(), ['anthropic-ratelimit-unified-status', 'content-type', 'request-id', 'retry-after']);
});

test('native API requests forward the selected client key and never substitute server credentials', () => {
  const provider = loadRegistry().get('claude-sonnet-5-5')!.provider;
  const environment = { ANTHROPIC_API_KEY: 'FAKE_SERVER_KEY' };
  const incoming = new Headers({ 'x-api-key': 'FAKE_CLIENT_KEY', authorization: 'Bearer FAKE_UNUSED_OAUTH', 'anthropic-beta': 'oauth-2025-04-20,test-feature', 'x-app': 'cli', 'x-stainless-runtime': 'node' });
  const headers = upstreamHeaders(incoming, provider, environment);
  assert.equal(headers.get('x-api-key'), 'FAKE_CLIENT_KEY');
  assert.equal(headers.get('authorization'), null);
  assert.equal(headers.get('anthropic-beta'), 'test-feature');
  assert.equal(headers.get('x-app'), 'cli');
  assert.equal(headers.get('x-stainless-runtime'), 'node');
  assert.equal(incoming.get('authorization'), 'Bearer FAKE_UNUSED_OAUTH');
  assert.equal(upstreamHeaders(new Headers({ authorization: 'Bearer FAKE_OAUTH' }), provider, environment).get('x-api-key'), null);
  assert.throws(() => upstreamHeaders(new Headers(), provider, environment), /API key or bearer/);
  assert.throws(() => upstreamHeaders(new Headers({ 'x-api-key': '', authorization: 'Bearer FAKE_OAUTH' }), provider, environment), /invalid header/);
  assert.throws(() => upstreamHeaders(new Headers({ 'x-api-key': 'FAKE_é' }), provider, environment), /invalid header/);
  assert.equal(upstreamHeaders(new Headers({ 'x-api-key': 'FAKE_KEY', 'anthropic-beta': 'oauth-2025-04-20' }), provider, {}).has('anthropic-beta'), false);
});
