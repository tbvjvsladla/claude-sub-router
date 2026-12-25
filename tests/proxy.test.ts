import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import test from 'node:test';
import { loadRegistry, NATIVE_AUTH_FEATURE, REASONING_FEATURE, REASONING_LEVELS } from '../src/config.ts';
import { createRouterServer } from '../src/proxy.ts';
import { COMPACTION_MODEL_HEADER, COMPACTION_POLICY_FEATURE, DYNAMIC_POLICY_HEADER } from '../src/subagents.ts';
import type { JsonObject } from '../src/config.ts';
import { assertRouterCompatibility } from '../src/launcher.ts';
import { applyMetaMessagesCompatibility } from '../src/meta-messages.ts';
import { defaultModelPolicy } from '../src/subagents.ts';

async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server): Promise<void> {
  await new Promise<void>(resolve => { server.close(() => resolve()); server.closeAllConnections(); });
}

test('OpenRouter prefers company and retries once with personal only for credit failures', async () => {
  const environment: NodeJS.ProcessEnv = {};
  const calls: { key: string | null; body: string }[] = [];
  let status = 200;
  let source: string | undefined;
  let personalStatus = 200;
  const proxy = createRouterServer(loadRegistry(), {
    environment,
    fetch: async (_input, init) => {
      const key = new Headers(init?.headers).get('authorization');
      calls.push({ key, body: String(init?.body) });
      const resultStatus = key === 'Bearer personal' ? personalStatus : status;
      return Response.json({ error: { metadata: { limit_source: source } } }, { status: resultStatus });
    },
  });
  const base = await listen(proxy);
  const send = async (model = 'O_gpt-6-luna', path = '/v1/messages') => {
    calls.length = 0;
    const response = await fetch(`${base}${path}`, {
      method: 'POST', body: JSON.stringify({ model }),
    });
    await response.text();
    return response.status;
  };
  const keys = () => calls.map(call => call.key);
  try {
    assert.equal(await send(), 503);
    assert.deepEqual(keys(), []);
    environment.P_OPENROUTER_API_KEY = 'personal';
    assert.equal(await send(), 200);
    assert.deepEqual(keys(), ['Bearer personal']);
    delete environment.P_OPENROUTER_API_KEY;
    environment.C_OPENROUTER_API_KEY = 'company';
    assert.equal(await send(), 200);
    assert.deepEqual(keys(), ['Bearer company']);
    environment.P_OPENROUTER_API_KEY = 'personal';
    assert.equal(await send('gpt-6-luna'), 200);
    assert.deepEqual(keys(), ['Bearer company']);
    assert.equal(JSON.parse(calls[0]?.body ?? '').model, 'openai/gpt-6-luna');
    for (const [code, reason, retry] of [
      [402, 'openrouter_credits', true], [402, 'openrouter_key_limit', true],
      [403, 'openrouter_key_limit', true], [402, 'openrouter_in_flight_budget', false],
      [403, 'openrouter_guardrail_budget', false], [402, undefined, false],
      [401, undefined, false], [429, undefined, false], [500, undefined, false],
    ] as const) {
      status = code;
      source = reason;
      assert.equal(await send('O_gpt-6-luna', '/v1/messages/count_tokens'), retry ? 200 : code);
      assert.deepEqual(keys(), retry ? ['Bearer company', 'Bearer personal'] : ['Bearer company']);
      if (retry) assert.equal(calls[0]?.body, calls[1]?.body);
    }
    status = 402;
    source = 'openrouter_credits';
    personalStatus = 402;
    assert.equal(await send(), 402);
    assert.deepEqual(keys(), ['Bearer company', 'Bearer personal']);
  } finally { await close(proxy); }
});

test('concurrent native login and API sessions retain their credentials, including token counts and provider errors', async () => {
  const calls: { url: string; model: string; headers: Headers }[] = [];
  const logs: unknown[] = [];
  let status = 200;
  const proxy = createRouterServer(loadRegistry(), {
    environment: { ANTHROPIC_API_KEY: 'FAKE_UNUSED_SERVER_KEY', DEEPSEEK_API_KEY: 'FAKE_DEEPSEEK_KEY', META_API_KEY: 'FAKE_META_KEY' },
    fetch: async (input, init) => {
      calls.push({ url: String(input), model: JSON.parse(String(init?.body)).model, headers: new Headers(init?.headers) });
      return Response.json({ type: status === 200 ? 'message' : 'error' }, { status });
    },
    log: (event, metadata) => logs.push({ event, metadata }),
  });
  const base = await listen(proxy);
  async function send(headers: Record<string, string>, path = '/v1/messages', model = 'claude-sonnet-5-5') {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers: { 'anthropic-beta': 'oauth-2025-04-20,test-feature', ...headers }, body: JSON.stringify({ model }) });
    await response.text(); return response.status;
  }
  try {
    for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
      assert.deepEqual(await Promise.all([
        send({ 'x-api-key': 'FAKE_CLIENT_KEY' }, path),
        send({ authorization: 'Bearer FAKE_LOGIN_TOKEN' }, path),
      ]), [200, 200]);
      const pair = calls.slice(-2);
      const api = pair.find(call => call.headers.has('x-api-key'))!;
      const login = pair.find(call => call.headers.has('authorization'))!;
      assert.equal(api.headers.get('x-api-key'), 'FAKE_CLIENT_KEY');
      assert.equal(api.headers.has('authorization'), false);
      assert.equal(api.headers.get('anthropic-beta'), 'test-feature');
      assert.equal(login.headers.get('authorization'), 'Bearer FAKE_LOGIN_TOKEN');
      assert.equal(login.headers.has('x-api-key'), false);
      assert.equal(login.headers.get('anthropic-beta'), 'oauth-2025-04-20,test-feature');
      assert.ok(pair.every(call => call.url === `https://api.anthropic.com${path}` && call.model === 'claude-sonnet-5-5'));
    }
    assert.equal(await send({ 'x-api-key': 'FAKE_CLIENT_KEY', authorization: 'Bearer FAKE_LOGIN_TOKEN' }, '/v1/messages', 'deepseek-flash'), 200);
    assert.equal(calls.at(-1)!.headers.get('x-api-key'), 'FAKE_DEEPSEEK_KEY');
    assert.equal(calls.at(-1)!.headers.has('authorization'), false);
    assert.equal(calls.at(-1)!.headers.get('anthropic-beta'), 'test-feature');
    for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
      assert.equal(await send({ 'x-api-key': 'FAKE_CLIENT_KEY', authorization: 'Bearer FAKE_LOGIN_TOKEN' }, path, 'muse-wonder-1.0'), 200);
      const meta = calls.at(-1)!;
      assert.equal(meta.url, `https://api.meta.ai${path}`);
      assert.equal(meta.model, 'muse-wonder-1.0');
      assert.equal(meta.headers.get('authorization'), 'Bearer FAKE_META_KEY');
      assert.equal(meta.headers.has('x-api-key'), false);
    }
    const before = calls.length;
    status = 401;
    assert.equal(await send({ 'x-api-key': 'FAKE_CLIENT_KEY' }), 401);
    assert.equal(calls.length, before + 1);
    assert.equal(calls.at(-1)!.headers.get('x-api-key'), 'FAKE_CLIENT_KEY');
    assert.equal(calls.at(-1)!.headers.has('authorization'), false);
    assert.equal(await send({}), 401);
    assert.equal(calls.length, before + 1);
    assert.equal(JSON.stringify(logs).includes('FAKE_'), false);
  } finally { await close(proxy); }
});

test('Sonnet 5 classifier forwards thinking off, caller auth and 429 without rerouting', async () => {
  const calls: { body: JsonObject; headers: Headers; url: string }[] = [];
  const events: { event: string; metadata: JsonObject }[] = [];
  const error = { type: 'error', error: { type: 'rate_limit_error', message: 'FAKE_LIMIT' } };
  const proxy = createRouterServer(loadRegistry(), {
    environment: { ANTHROPIC_API_KEY: 'FAKE_SERVER_KEY' },
    fetch: async (input, init) => {
      calls.push({ body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers), url: String(input) });
      return Response.json(error, { status: 429, headers: { 'retry-after': '30', 'anthropic-ratelimit-unified-status': 'rejected' } });
    },
    log: (event, metadata) => events.push({ event, metadata }),
  });
  const base = await listen(proxy);
  const body = { model: 'claude-sonnet-5', thinking: { type: 'disabled' }, max_tokens: 64 };
  try {
    const response = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-api-key': 'FAKE_CLIENT_KEY', 'x-claude-code-request-class': 'auxiliary' },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '30');
    assert.equal(response.headers.get('anthropic-ratelimit-unified-status'), 'rejected');
    assert.deepEqual(await response.json(), error);
    assert.equal(calls.length, 1);
    const [call] = calls;
    assert.ok(call);
    assert.deepEqual(call.body, body);
    assert.equal(call.url, 'https://api.anthropic.com/v1/messages');
    assert.equal(call.headers.get('x-api-key'), 'FAKE_CLIENT_KEY');

    const rejected = await fetch(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'x-claude-code-request-class': 'auxiliary' },
      body: JSON.stringify({ model: 'missing-sonnet', messages: [{ role: 'user', content: 'FAKE_PROMPT' }] }),
    });
    assert.equal(rejected.status, 400);
    assert.deepEqual(await rejected.json(), { detail: 'Unknown model' });
    assert.equal(calls.length, 1);
    assert.deepEqual(events.at(-1), {
      event: 'REJECTED',
      metadata: { status: 400, reason: 'unknown_model', requested_model: 'missing-sonnet', request_class: 'auxiliary', path: '/v1/messages' },
    });
    assert.equal(JSON.stringify(events).includes('FAKE_'), false);
  } finally {
    await close(proxy);
  }
});

test('compaction policy is isolated per client and official request class; other requests keep their model', async () => {
  const registry = loadRegistry();
  const calls: { body: JsonObject; headers: Headers; url: string }[] = [];
  const events: { event: string; metadata: JsonObject }[] = [];
  let upstreamStatus = 200;
  const proxy = createRouterServer(registry, {
    environment: { MOONSHOT_API_KEY: 'FAKE_KIMI', DEEPSEEK_API_KEY: 'FAKE_DEEPSEEK', OPENROUTER_API_KEY: 'FAKE_OPENROUTER' },
    fetch: async (input, init) => {
      calls.push({ body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers), url: String(input) });
      return new Response(JSON.stringify({ result: upstreamStatus === 200 ? 'ok' : 'provider error' }), { status: upstreamStatus });
    },
    log: (event, metadata) => events.push({ event, metadata }),
  });
  const base = await listen(proxy);
  const history = [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'FAKE_THINKING', signature: 'FAKE_SIGNATURE' }] }, { role: 'user', content: 'Please compact this conversation' }];
  const body = { model: 'kimi-k3.1-pro', messages: history, system: [{ type: 'text', text: 'FAKE_SYSTEM' }], tools: [{ name: 'Artifact', input_schema: { type: 'object', properties: { value: { type: 'string', pattern: '^[^\\0]*$' } } } }], thinking: { type: 'adaptive' }, output_config: { effort: 'low' } };
  const original = structuredClone(body);
  async function send(headers: Record<string, string>, path = '/v1/messages', requestedBody = body) {
    const response = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(requestedBody) });
    await response.text(); return response;
  }
  try {
    const policy = { ...defaultModelPolicy(), compaction: { model: 'O_gpt-6-luna' } };
    await assertRouterCompatibility(registry, policy, (_input, init) => fetch(`${base}/health`, init));
    await assert.rejects(() => assertRouterCompatibility(new Map(), defaultModelPolicy(), async () => Response.json({ features: [] })), /claude-sub-router restart/);
    await assert.rejects(() => assertRouterCompatibility(registry, policy, async () => Response.json({ status: 'ok', runtime: 'typescript', models: [...registry.keys()] })), /claude-sub-router restart/);
    await assert.rejects(() => assertRouterCompatibility(registry, defaultModelPolicy(), async () => Response.json({ features: [COMPACTION_POLICY_FEATURE, REASONING_FEATURE] })), /claude-sub-router restart/);
    await assert.rejects(() => assertRouterCompatibility(registry, policy, async () => Response.json({ features: [NATIVE_AUTH_FEATURE, REASONING_FEATURE] })), /claude-sub-router restart/);
    await assert.rejects(() => assertRouterCompatibility(registry, policy, async () => Response.json({ features: [NATIVE_AUTH_FEATURE, COMPACTION_POLICY_FEATURE] })), /claude-sub-router restart/);
    for (const requestClass of [undefined, 'main', 'subagent', 'workflow', 'auxiliary', 'future-class']) {
      const headers: Record<string, string> = { [COMPACTION_MODEL_HEADER]: 'deepseek-flash', 'x-claude-code-compaction': 'manual' };
      if (requestClass) headers['x-claude-code-request-class'] = requestClass;
      assert.equal((await send(headers)).status, 200);
      assert.equal(calls.at(-1)!.body.model, 'k3.1-pro');
      assert.equal(calls.at(-1)!.headers.get(COMPACTION_MODEL_HEADER), null);
    }
    assert.equal((await send({ 'x-claude-code-request-class': 'compaction' })).status, 200);
    assert.equal(calls.at(-1)!.body.model, 'k3.1-pro');
    for (const trigger of ['manual', 'auto', 'reactive']) {
      assert.equal((await send({ [COMPACTION_MODEL_HEADER]: 'deepseek-flash', 'x-claude-code-request-class': 'compaction', 'x-claude-code-compaction': trigger, authorization: 'Bearer FAKE_OAUTH' })).status, 200);
      const call = calls.at(-1)!;
      assert.equal(call.body.model, 'deepseek-flash');
      assert.deepEqual({ ...call.body, model: 'kimi-k3.1-pro', tools: original.tools }, original);
      const tools = call.body.tools as { input_schema: { properties: { value: { pattern: string } } } }[];
      assert.equal(tools[0]!.input_schema.properties.value.pattern, String.raw`^[^\u0000]*$`);
      assert.equal(call.headers.get('authorization'), null);
      assert.equal(call.headers.get('x-api-key'), 'FAKE_DEEPSEEK');
      assert.equal(call.headers.get(COMPACTION_MODEL_HEADER), null);
      assert.equal(events.filter(item => item.event === 'REQUEST').at(-1)!.metadata.model, 'deepseek-flash');
      assert.equal(events.filter(item => item.event === 'REQUEST').at(-1)!.metadata.requested_model, 'kimi-k3.1-pro');
    }
    const before = calls.length;
    await Promise.all(['deepseek-flash', 'O_gpt-6-luna'].map(model => send({ [COMPACTION_MODEL_HEADER]: model, 'x-claude-code-request-class': 'compaction' })));
    assert.deepEqual(new Set(calls.slice(before).map(call => call.body.model)), new Set(['deepseek-flash', 'openai/gpt-6-luna']));
    assert.equal((await send({ [COMPACTION_MODEL_HEADER]: 'O_gpt-6-luna', 'x-claude-code-request-class': 'compaction' }, '/v1/messages/count_tokens')).status, 200);
    assert.equal(calls.at(-1)!.body.model, 'openai/gpt-6-luna');
    // Native aliases need not be registered when an explicit compaction policy selects a registered target.
    assert.equal((await send({ [COMPACTION_MODEL_HEADER]: 'O_gpt-6-luna', 'x-claude-code-request-class': 'compaction' }, '/v1/messages', { ...body, model: 'unregistered-native-id' })).status, 200);
    assert.equal(calls.at(-1)!.body.model, 'openai/gpt-6-luna');
    const count = calls.length;
    assert.equal((await send({ [COMPACTION_MODEL_HEADER]: 'missing', 'x-claude-code-request-class': 'compaction' })).status, 400);
    assert.equal(calls.length, count);
    upstreamStatus = 400;
    assert.equal((await send({ [COMPACTION_MODEL_HEADER]: 'O_gpt-6-luna', 'x-claude-code-request-class': 'compaction' })).status, 400);
    assert.equal(calls.length, count + 1);
    assert.equal(calls.at(-1)!.body.model, 'openai/gpt-6-luna');
    assert.deepEqual(body, original);
  } finally { await close(proxy); }
});

test('dynamic compaction follows policy changes without changing other requests', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'claude-sub-dynamic-'));
  const path = join(directory, 'policy.yaml');
  const upstream: string[] = [];
  const proxy = createRouterServer(loadRegistry(), {
    environment: { DEEPSEEK_API_KEY: 'FAKE' },
    fetch: async (_input, init) => {
      upstream.push(JSON.parse(String(init?.body)).model);
      return Response.json({ ok: true });
    },
  });
  const base = await listen(proxy);
  const headers = { [DYNAMIC_POLICY_HEADER]: `path.${Buffer.from(path).toString('base64url')}`, 'x-claude-code-request-class': 'compaction' };
  const body = JSON.stringify({ model: 'deepseek-flash', messages: [] });
  try {
    writeFileSync(path, 'compaction:\n  model: deepseek-pro\n');
    assert.equal((await fetch(`${base}/v1/messages`, { method: 'POST', headers, body })).status, 200);
    assert.equal(upstream.at(-1), 'deepseek-v4-pro');
    writeFileSync(path, 'compaction:\n  model: inherit\n');
    assert.equal((await fetch(`${base}/v1/messages`, { method: 'POST', headers, body })).status, 200);
    assert.equal(upstream.at(-1), 'deepseek-flash');
    writeFileSync(path, 'compaction:\n  model: invalid\n');
    const before = upstream.length;
    assert.equal((await fetch(`${base}/v1/messages`, { method: 'POST', headers, body })).status, 400);
    assert.equal(upstream.length, before);
    const deviceHeaders = { ...headers, [DYNAMIC_POLICY_HEADER]: `path.${Buffer.from('/dev/null').toString('base64url')}` };
    assert.equal((await fetch(`${base}/v1/messages`, { method: 'POST', headers: deviceHeaders, body })).status, 400);
    assert.equal(upstream.length, before);
    assert.equal((await fetch(`${base}/v1/messages`, { method: 'POST', headers: { ...headers, 'x-claude-code-request-class': 'main' }, body })).status, 200);
    assert.equal(upstream.at(-1), 'deepseek-flash');
  } finally { await close(proxy); rmSync(directory, { recursive: true, force: true }); }
});

test('Artifact schemas work for DeepSeek Flash and Pro after switching models, including streaming and token counts', async () => {
  const registry = loadRegistry();
  const calls: JsonObject[] = [];
  const environment: NodeJS.ProcessEnv = {};
  for (const { provider } of registry.values()) if (provider.api_key_env) environment[provider.api_key_env] = 'FAKE_PROVIDER_KEY';
  const proxy = createRouterServer(registry, { environment, fetch: async (_input, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return new Response('event: message_stop\ndata: {"type":"message_stop"}\n\n', { headers: { 'content-type': 'text/event-stream' } });
  } });
  const base = await listen(proxy);
  const originalPattern = String.raw`^[^\0]*$`;
  const compatiblePattern = String.raw`^[^\u0000]*$`;
  const schema = { type: 'object', properties: { path: { type: 'string', pattern: originalPattern }, literal: { const: { pattern: originalPattern } } }, required: ['path'] };
  const originalSchema = structuredClone(schema);
  const messages = [{ role: 'assistant', content: [{ type: 'thinking', thinking: 'FAKE_THINKING', signature: 'FAKE_SIGNATURE' }] }, { role: 'user', content: originalPattern }];
  try {
    for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
      for (const model of ['kimi-k3.1-pro', 'deepseek-flash', 'minimax-m3.1-flash', 'deepseek-pro', 'claude-sonnet-5-5']) {
        const response = await fetch(`${base}${path}`, { method: 'POST', headers: { authorization: 'Bearer FAKE_NATIVE_TOKEN' }, body: JSON.stringify({ model, stream: true, thinking: { type: 'adaptive' }, output_config: { effort: 'xhigh' }, tools: [{ name: 'Artifact', input_schema: schema }], messages }) });
        assert.equal(response.status, 200);
        assert.match(await response.text(), /message_stop/);
        const wire = calls.at(-1)!;
        const expectedSchema = model.startsWith('deepseek-') ? { ...originalSchema, properties: { ...originalSchema.properties, path: { ...originalSchema.properties.path, pattern: compatiblePattern } } } : originalSchema;
        assert.deepEqual(wire.tools, [{ name: 'Artifact', input_schema: expectedSchema }]);
        assert.deepEqual(wire.messages, messages);
        assert.equal(wire.model, registry.get(model)!.model.upstream_model);
      }
    }
    assert.deepEqual(schema, originalSchema);
  } finally { await close(proxy); }
});

test('inline tool additions use each provider format, including compaction and token counts', async () => {
  const registry = loadRegistry();
  const calls: JsonObject[] = [];
  const environment: NodeJS.ProcessEnv = { DEEPSEEK_API_KEY: 'FAKE_DEEPSEEK', MOONSHOT_API_KEY: 'FAKE_KIMI' };
  const proxy = createRouterServer(registry, { environment, fetch: async (_input, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ type: 'message' });
  } });
  const base = await listen(proxy);
  const definition = { name: 'mcp__docs__read', input_schema: { type: 'object', properties: { path: { type: 'string', pattern: String.raw`^[^\0]*$` } } } };
  const messages = [{ role: 'user', content: 'hello' }, { role: 'system', content: [{ type: 'text', text: 'New tools' }, { type: 'tool_addition', tool: { type: 'tool_definition', definition } }] }];
  const original = structuredClone(messages);
  try {
    for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
      for (const model of ['deepseek-flash', 'deepseek-pro', 'kimi-k3.1-pro']) {
        for (const compaction of [false, true]) {
          const headers: Record<string, string> = compaction ? { [COMPACTION_MODEL_HEADER]: 'deepseek-flash', 'x-claude-code-request-class': 'compaction' } : {};
          const response = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify({ model, messages, stream: true, output_config: { effort: 'xhigh' } }) });
          assert.equal(response.status, 200);
          await response.text();
          const wire = calls.at(-1)!;
          if (model === 'kimi-k3.1-pro' && !compaction) {
            assert.deepEqual(wire.messages, [messages[0], { role: 'system', content: [messages[1]!.content[0]] }]);
            assert.deepEqual(wire.tools, [definition]);
          } else {
            const normalizedDefinition = { ...definition, defer_loading: true, input_schema: { ...definition.input_schema, properties: { path: { type: 'string', pattern: String.raw`^[^\u0000]*$` } } } };
            assert.deepEqual(wire.tools, [normalizedDefinition]);
            assert.deepEqual(wire.messages, [messages[0], { role: 'system', content: [messages[1]!.content[0], { type: 'tool_addition', tool: { type: 'tool_reference', name: definition.name } }] }]);
          }
        }
      }
    }
    assert.deepEqual(messages, original);
  } finally { await close(proxy); }
});

test('real loopback HTTP preserves routing, auth, JSON, SSE, gzip and provider errors for every model', async () => {
  const registry = loadRegistry(undefined, 'profiles: [{id: local-test, base_url: http://localhost:8000/v1, upstream_model: demo}]');
  const calls: { headers: Record<string, unknown>; body: Record<string, unknown>; url: string }[] = [];
  let status = 200;
  let compressed = false;
  let content = '';
  let contentType = 'application/json';
  const upstream = createServer(async (request, response) => {
    const chunks: Buffer[] = []; for await (const chunk of request) chunks.push(Buffer.from(chunk));
    calls.push({ headers: request.headers, body: JSON.parse(Buffer.concat(chunks).toString()), url: request.url ?? '' });
    const bytes = compressed ? gzipSync(content) : Buffer.from(content);
    response.writeHead(status, { 'content-type': contentType, 'retry-after': '7', 'x-should-retry': 'false', 'anthropic-ratelimit-unified-status': 'rejected', 'request-id': 'fake-id', 'set-cookie': 'FAKE_SECRET', 'authorization': 'FAKE_SECRET', ...(compressed ? { 'content-encoding': 'gzip' } : {}) });
    response.end(bytes);
  });
  const upstreamUrl = await listen(upstream);
  const environment: NodeJS.ProcessEnv = {};
  for (const { provider } of registry.values()) if (provider.api_key_env) environment[provider.api_key_env] = 'FAKE_PROVIDER_KEY';
  const proxy = createRouterServer(registry, { environment, fetch: (input, init) => {
    const url = new URL(String(input)); return fetch(`${upstreamUrl}${url.pathname}${url.search}`, init);
  } });
  const base = await listen(proxy);
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await (await fetch(`${base}/health`)).json() as { runtime: string }).runtime, 'typescript');
    assert.equal((await (await fetch(`${base}/v1/models`)).json() as { data: unknown[] }).data.length, registry.size);
    for (const [modelId, { model, provider }] of registry) {
      for (const [path, code, stream, gzip] of [
        ['/v1/messages', 200, false, false], ['/v1/messages', 200, true, false],
        ['/v1/messages', 401, false, false], ['/v1/messages', 403, true, false], ['/v1/messages', 429, false, false],
        ['/v1/messages/count_tokens', 200, false, false], ['/v1/messages/count_tokens', 401, false, false], ['/v1/messages/count_tokens', 429, false, false],
        ['/v1/messages', 200, false, true], ['/v1/messages', 200, true, true],
      ] as const) {
        status = code; compressed = gzip;
        contentType = stream && code === 200 ? 'text/event-stream' : 'application/json';
        content = code >= 400 ? JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'FAKE_ERROR' } }) : stream ? 'event: message_stop\ndata: {"type":"message_stop"}\n\n' : JSON.stringify({ input_tokens: 12 });
        const before = calls.length;
        const response = await fetch(`${base}${path}?beta=true`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer FAKE_OAUTH', 'x-router-token': 'FAKE_LOCAL', 'anthropic-beta': 'oauth-2025-04-20,test-feature' }, body: JSON.stringify({ model: modelId, stream, messages: [{ role: 'user', content: 'FAKE_PROMPT' }], output_config: { effort: 'xhigh' } }) });
        assert.equal(response.status, code);
        assert.equal(await response.text(), content);
        assert.equal(calls.length, before + 1);
        assert.equal(response.headers.get('retry-after'), '7');
        assert.equal(response.headers.get('request-id'), 'fake-id');
        for (const name of ['set-cookie', 'authorization', 'content-encoding']) assert.equal(response.headers.has(name), false);
        const call = calls.at(-1)!;
        assert.equal(call.url.endsWith(`${path}?beta=true`), true);
        assert.equal(call.body.model, model.upstream_model);
        assert.equal(call.headers['x-router-token'], undefined);
        if (provider.auth === 'none') {
          assert.equal(call.headers.authorization, undefined);
          assert.equal(call.headers['x-api-key'], undefined);
          assert.equal(call.headers['anthropic-beta'], undefined);
        } else if (provider.auth === 'claude_subscription' || provider.auth === 'claude_native') {
          assert.equal(call.headers.authorization, 'Bearer FAKE_OAUTH'); assert.equal(call.headers['x-api-key'], undefined);
        } else {
          if (provider.api_key_header === 'authorization') {
            assert.equal(call.headers.authorization, 'Bearer FAKE_PROVIDER_KEY'); assert.equal(call.headers['x-api-key'], undefined);
          } else {
            assert.equal(call.headers.authorization, undefined); assert.equal(call.headers['x-api-key'], 'FAKE_PROVIDER_KEY');
          }
          assert.equal(call.headers['anthropic-beta'], 'test-feature');
        }
        if (modelId === 'minimax-m3') assert.equal(call.body.output_config, undefined);
        else assert.equal((call.body.output_config as Record<string, string>).effort, model.reasoning?.mode === 'map' ? model.reasoning.mapping?.xhigh : 'xhigh');
      }
    }
    assert.equal(calls.length, registry.size * 10);
    const before = calls.length;
    for (const [body, expected] of [[{ model: 'unknown' }, 400], [{ model: 3 }, 400], [[], 400]] as const) {
      const response = await fetch(`${base}/v1/messages`, { method: 'POST', body: JSON.stringify(body) });
      assert.equal(response.status, expected); await response.body?.cancel();
    }
    for (const [modelId, { provider }] of registry) {
      if (provider.auth === 'none') {
        assert.equal(calls.length, before);
        const result = await fetch(`${base}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: modelId }) });
        assert.equal(result.status, 200);
        await result.body?.cancel();
        assert.equal(calls.length, before + 1);
        continue;
      }
      if (provider.api_key_env) delete environment[provider.api_key_env];
      const response = await fetch(`${base}/v1/messages`, { method: 'POST', body: JSON.stringify({ model: modelId }) });
      assert.equal(response.status, provider.auth === 'claude_subscription' || provider.auth === 'claude_native' ? 401 : 503); await response.body?.cancel();
    }
    assert.equal(calls.length, before + 1);
    assert.equal((await fetch(`${base}/api/hello`, { method: 'HEAD' })).status, 404);
  } finally { await close(proxy); await close(upstream); }
});

test('six reasoning levels and the thinking toggle use each provider policy over HTTP', async () => {
  const registry = loadRegistry();
  const calls: JsonObject[] = [];
  const environment: NodeJS.ProcessEnv = {};
  for (const { provider } of registry.values()) if (provider.api_key_env) environment[provider.api_key_env] = 'FAKE_PROVIDER_KEY';
  const proxy = createRouterServer(registry, { environment, fetch: async (_input, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return Response.json({ type: 'message' });
  } });
  const base = await listen(proxy);
  // Expected wire values are independent of the YAML and mapping implementation.
  const expected: Record<string, (string | null)[]> = {
    'claude-sonnet-5-5': [null, 'low', 'medium', 'high', 'xhigh', 'max'],
    'O_gpt-6.1-sol': [null, 'low', 'medium', 'high', 'xhigh', 'max'],
    'O_gpt-6-luna': [null, 'low', 'medium', 'high', 'xhigh', 'max'],
    'O_gpt-6.1-terra': [null, 'low', 'medium', 'high', 'xhigh', 'max'],
    'O_claude-haiku-5.5': [null, 'low', 'medium', 'high', 'xhigh', 'max'],
    'deepseek-pro': [null, 'low', 'high', 'high', 'high', 'max'],
    'deepseek-flash': [null, 'low', 'high', 'high', 'high', 'max'],
    'kimi-k3.1-pro': [null, 'low', 'high', 'high', 'max', 'max'],
    'kimi-k3.2-flash': [null, 'low', 'high', 'high', 'max', 'max'],
    'minimax-m3': [null, null, null, null, null, null],
    'minimax-m3.1-flash': [null, 'low', 'medium', 'high', 'xhigh', 'max'],
    'glm-5.4': [null, 'low', 'high', 'high', 'max', 'max'],
    'glm-5.3-flash': [null, 'low', 'high', 'high', 'max', 'max'],
    'muse-wonder-1.0': [null, 'low', 'medium', 'high', 'xhigh', 'max'],
  };
  try {
    for (const [modelId, wireEfforts] of Object.entries(expected)) {
      for (const path of ['/v1/messages', '/v1/messages/count_tokens']) {
        for (const [index, effort] of REASONING_LEVELS.entries()) {
          // A disabled toggle overrides the old positive effort sent by Claude.
          for (const toggleOff of [false, true]) {
            const body = { model: modelId, max_tokens: 1024, thinking: toggleOff ? { type: 'disabled' } : { type: 'adaptive', display: 'updates', budget_tokens: 8192 }, output_config: { effort, format: { type: 'json_schema' } }, messages: [{ role: 'user', content: 'FAKE' }], tools: [{ name: 'Read' }] };
            const before = calls.length;
            const response = await fetch(`${base}${path}`, { method: 'POST', headers: { authorization: 'Bearer FAKE_OAUTH' }, body: JSON.stringify(body) });
            const none = toggleOff || effort === 'none';
            const unsupported = none && ['claude-sonnet-5-5', 'O_gpt-6.1-sol', 'minimax-m3.1-flash', 'kimi-k3.1-pro', 'kimi-k3.2-flash', 'glm-5.4', 'glm-5.3-flash', 'muse-wonder-1.0'].includes(modelId);
            assert.equal(response.status, unsupported ? 400 : 200, `${modelId} ${effort} ${path} toggleOff=${toggleOff}`);
            const result = await response.text();
            if (unsupported) {
              assert.match(result, /does not support reasoning effort: none/);
              assert.equal(calls.length, before);
              continue;
            }
            assert.equal(calls.length, before + 1);
            const wire = calls.at(-1)!;
            const wireEffort = wireEfforts[none ? 0 : index];
            assert.deepEqual(wire.output_config, wireEffort === null ? { format: body.output_config.format } : { effort: wireEffort, format: body.output_config.format });
            const thinking = modelId === 'muse-wonder-1.0' ? { ...body.thinking, display: 'summarized' } : body.thinking;
            assert.deepEqual(wire.thinking, none ? { type: 'disabled' } : thinking);
            assert.deepEqual(wire.messages, body.messages);
            assert.deepEqual(wire.tools, body.tools);
            assert.equal(wire.model, registry.get(modelId)!.model.upstream_model);
          }
        }
      }
    }
  } finally { await close(proxy); }
});

test('Meta downgrades one-hour cache controls without changing tool input or the caller’s request', () => {
  const cache_control = { type: 'ephemeral', ttl: '1h' };
  const text = { type: 'text', text: 'Read result', cache_control };
  const toolUse = { type: 'tool_use', name: 'Read', input: { cache_control } };
  const body = {
    cache_control, system: [text], tools: [{ name: 'Read', cache_control }],
    messages: [
      { role: 'assistant', content: [toolUse] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_id', content: [text] }] },
    ],
    thinking: { type: 'adaptive', display: 'omitted' },
  };
  const original = structuredClone(body);
  const shortCache = { type: 'ephemeral', ttl: '5m' };
  const normalizedText = { ...text, cache_control: shortCache };
  assert.deepEqual(applyMetaMessagesCompatibility(body), {
    ...body, cache_control: shortCache, system: [normalizedText], tools: [{ name: 'Read', cache_control: shortCache }],
    messages: [body.messages[0], { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool_id', content: [normalizedText] }] }],
  });
  assert.deepEqual(body, original);
});

test('SSE streams immediately with backpressure and cancels upstream on disconnect', async () => {
  const registry = loadRegistry();
  let cancelled = false;
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write('data: first\n\n');
    const timer = setTimeout(() => response.end('data: final\n\n'), 2000);
    response.once('close', () => { clearTimeout(timer); cancelled = true; });
  });
  const address = await listen(upstream);
  const proxy = createRouterServer(registry, { environment: { MOONSHOT_API_KEY: 'FAKE' }, fetch: (_input, init) => fetch(address, init) });
  const base = await listen(proxy);
  try {
    const started = performance.now();
    const controller = new AbortController();
    const response = await fetch(`${base}/v1/messages`, { method: 'POST', signal: controller.signal, body: JSON.stringify({ model: 'kimi-k3.1-pro', stream: true }) });
    const reader = response.body!.getReader();
    const first = await reader.read();
    assert.equal(new TextDecoder().decode(first.value), 'data: first\n\n');
    assert.ok(performance.now() - started < 1500);
    controller.abort(); await reader.cancel().catch(() => {});
    for (let attempt = 0; attempt < 50 && !cancelled; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(cancelled, true);
  } finally { await close(proxy); await close(upstream); }
});

test('invalid JSON, body limits and upstream failures are bounded', async () => {
  const proxy = createRouterServer(loadRegistry(), { environment: { MOONSHOT_API_KEY: 'FAKE' }, bodyLimit: 100, fetch: async () => { throw new TypeError('FAKE_PRIVATE_DETAIL'); } });
  const base = await listen(proxy);
  try {
    for (const [body, status] of [['{', 400], ['x'.repeat(101), 413], ['{"model":"kimi-k3.1-pro"}', 502]] as const) {
      const response = await fetch(`${base}/v1/messages`, { method: 'POST', body });
      assert.equal(response.status, status); assert.equal((await response.text()).includes('FAKE_PRIVATE_DETAIL'), false);
    }
  } finally { await close(proxy); }
});

test('upstream timeouts abort the connection and redirects never forward credentials', async () => {
  const registry = loadRegistry();
  let disconnected = false;
  let redirectCalls = 0;
  const target = createServer((_request, response) => { redirectCalls++; response.end('unexpected'); });
  const targetUrl = await listen(target);
  const upstream = createServer((request, response) => {
    if (request.url === '/redirect') { response.writeHead(307, { location: targetUrl }); response.end('redirect'); }
    else response.once('close', () => { disconnected = true; });
  });
  const address = await listen(upstream);
  let redirect = false;
  const proxy = createRouterServer(registry, { environment: { MOONSHOT_API_KEY: 'FAKE' }, timeoutMs: 50, fetch: (_input, init) => fetch(`${address}/${redirect ? 'redirect' : 'timeout'}`, init) });
  const base = await listen(proxy);
  try {
    const response = await fetch(`${base}/v1/messages`, { method: 'POST', body: '{"model":"kimi-k3.1-pro"}' });
    assert.equal(response.status, 502); await response.text();
    for (let attempt = 0; attempt < 50 && !disconnected; attempt++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(disconnected, true);
    redirect = true;
    const redirected = await fetch(`${base}/v1/messages`, { method: 'POST', body: '{"model":"kimi-k3.1-pro"}', redirect: 'manual' });
    assert.equal(redirected.status, 307); assert.equal(await redirected.text(), 'redirect');
    assert.equal(redirectCalls, 0); assert.equal(redirected.headers.has('location'), false);
  } finally { await close(proxy); await close(upstream); await close(target); }
});
