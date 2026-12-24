import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { getDefaultModel, loadRegistry, localBaseUrl, parseProfiles, ROOT } from '../src/config.ts';
import { updateProfiles } from '../src/local-model.ts';
import { applyReasoning, upstreamHeaders } from '../src/proxy.ts';
import { buildSettings } from '../src/settings.ts';

const fixture = { base_url: 'http://localhost:8080/v1', upstream_model: 'example' };

test('local profiles share a file, keep the default and cannot change public providers', () => {
  const base = loadRegistry(undefined, '');
  const first = updateProfiles('', 'add', 'local-first', fixture);
  const second = updateProfiles('# hello\n' + first, 'add', 'local-second', fixture);
  const edited = updateProfiles(second, 'edit', 'local-first', { display_name: 'First', context_window: 1048576 });
  assert.match(edited, /# hello/);
  const combined = loadRegistry(undefined, edited);
  assert.equal(getDefaultModel(combined), getDefaultModel(base));
  for (const [id, entry] of base) assert.deepEqual(combined.get(id), entry);
  const settings = buildSettings({}, combined);
  assert.deepEqual((settings.availableModels as string[]).filter(id => id.startsWith('local-')), ['local-first', 'local-second']);
  const { provider, model } = combined.get('local-first')!;
  assert.equal(provider.base_url, 'http://localhost:8080');
  assert.equal(model.context?.window, 1048576);
  assert.equal(model.display_name, 'First');
  const input = { thinking: { type: 'disabled' }, output_config: { effort: 'high' } };
  assert.deepEqual(applyReasoning(input, model), input);
  const headers = upstreamHeaders(new Headers({ authorization: 'Bearer test', 'x-api-key': 'test' }), provider, {});
  assert.deepEqual([...headers.keys()].sort(), ['anthropic-version', 'content-type']);
  assert.deepEqual(parseProfiles(updateProfiles(edited, 'remove', 'local-first', {})), [{ id: 'local-second', ...fixture }]);
  assert.deepEqual(loadRegistry(undefined, updateProfiles(first, 'remove', 'local-first', {})), base);
});

test('local schema rejects unsafe URLs, ambiguous or invalid entries and public aliases', () => {
  const first = updateProfiles('', 'add', 'local-first', fixture);
  assert.throws(() => updateProfiles(first, 'add', 'local-first', fixture));
  assert.throws(() => updateProfiles(first, 'remove', 'meta', {}));
  assert.throws(() => updateProfiles(first, 'edit', 'local-first', { context_window: 0 }));
  assert.throws(() => updateProfiles('', 'add', 'deepseek-pro', fixture));
  assert.throws(() => parseProfiles('profiles: []\nprofiles: []'));
  assert.throws(() => loadRegistry(undefined, JSON.stringify({ profiles: [...parseProfiles(first), ...parseProfiles(first)] })));
  for (const bad of ['file:///tmp', 'http://a:b@host', 'https://host/?key=foo', 'http://host/#x']) {
    assert.throws(() => localBaseUrl(bad));
  }
  const example = readFileSync(join(ROOT, 'config/providers.local.example.yaml'), 'utf8');
  assert.equal(parseProfiles(example).length, 2);
  assert.equal(loadRegistry(undefined, example).get('local-small')?.provider.auth, 'none');
});
