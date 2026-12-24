import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDocument } from 'yaml';

export const ROOT = fileURLToPath(new URL('../', import.meta.url));
export const NATIVE_AUTH_FEATURE = 'claude-native-auth';
export const REASONING_FEATURE = 'reasoning-six-levels';
export const REASONING_LEVELS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
export const OPENROUTER_PROVIDER = 'openrouter-openai';
export const OPENROUTER_KEYS = {
  company: 'C_OPENROUTER_API_KEY',
  personal: 'P_OPENROUTER_API_KEY',
  legacy: 'OPENROUTER_API_KEY',
} as const;
export type JsonObject = Record<string, unknown>;
export type ReasoningTarget = string | { action: 'disable' | 'omit' | 'error' };
export interface Reasoning {
  mode: 'observe' | 'map' | 'omit';
  source?: { effort: string; thinking?: string };
  mapping?: Record<string, ReasoningTarget>;
  unsupported_level?: string;
}
export interface Model {
  id: string;
  upstream_model: string;
  display_name: string;
  description?: string;
  default?: boolean;
  auto_mode_only?: boolean;
  context?: { window: number; auto_compact_threshold?: number };
  reasoning?: Reasoning;
}
export interface Provider {
  id: string;
  name: string;
  protocol: 'anthropic';
  base_url: string;
  auth?: 'none' | 'api_key' | 'claude_subscription' | 'claude_native';
  api_key_env?: string;
  api_key_header?: 'x-api-key' | 'authorization';
}
export type Registry = Map<string, { provider: Provider; model: Model }>;
export class ConfigError extends Error {}

/** Resolves existing OpenRouter selections without adding them to the picker. */
export function resolveModelId(registry: Registry, id: string): string {
  if (!registry.has(id) && (id === 'gpt-6.1-sol' || id === 'gpt-6-luna')) {
    const renamed = `O_${id}`;
    if (registry.get(renamed)?.provider.id === OPENROUTER_PROVIDER) return renamed;
  }
  return id;
}

export function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function fields(value: unknown, required: Record<string, string>, optional: Record<string, string>, location: string): asserts value is JsonObject {
  if (!isObject(value)) throw new ConfigError(`${location}: expected an object`);
  for (const name of Object.keys(required)) {
    if (!Object.hasOwn(value, name)) throw new ConfigError(`${location}: missing field ${name}`);
  }
  const schema = { ...required, ...optional };
  for (const [name, field] of Object.entries(value)) {
    const expected = Object.hasOwn(schema, name) ? schema[name] : undefined;
    if (!expected) throw new ConfigError(`${location}: unknown field ${name}`);
    const valid = expected === 'object' ? isObject(field)
      : expected === 'array' ? Array.isArray(field)
      : expected === 'integer' ? Number.isSafeInteger(field) && Number(field) > 0
      : typeof field === expected;
    if (!valid || (typeof field === 'string' && !field.trim())) {
      throw new ConfigError(`${location}.${name}: expected non-empty ${expected}`);
    }
  }
}

export function validateReasoning(value: unknown, location: string): asserts value is Reasoning {
  fields(value, { mode: 'string' }, { source: 'object', mapping: 'object', unsupported_level: 'string' }, location);
  if (value.mode === 'observe') return;
  if (value.mode !== 'map' && value.mode !== 'omit') throw new ConfigError(`${location}: mode must be observe, map or omit`);
  if (value.unsupported_level !== undefined && value.unsupported_level !== 'error') {
    throw new ConfigError(`${location}: only unsupported_level: error is supported`);
  }
  fields(value.source, { effort: 'string' }, { thinking: 'string' }, `${location}.source`);
  if (value.source.effort !== 'output_config.effort' || (value.source.thinking ?? 'thinking') !== 'thinking') {
    throw new ConfigError(`${location}: unsupported reasoning source`);
  }
  if (value.mode === 'omit') {
    if (value.mapping !== undefined || value.unsupported_level !== undefined) throw new ConfigError(`${location}: omit must not define mapping or unsupported_level`);
    return;
  }
  if (!isObject(value.mapping)) throw new ConfigError(`${location}: mapping must be an object`);
  for (const level of REASONING_LEVELS) {
    if (!Object.hasOwn(value.mapping, level)) throw new ConfigError(`${location}.mapping: missing level ${level}`);
  }
  for (const [level, effort] of Object.entries(value.mapping)) {
    if (!REASONING_LEVELS.some(known => known === level)) throw new ConfigError(`${location}.mapping: unknown level ${level}`);
    if (isObject(effort)) {
      fields(effort, { action: 'string' }, {}, `${location}.mapping.${level}`);
      if (!['disable', 'omit', 'error'].includes(String(effort.action))) {
        throw new ConfigError(`${location}.mapping.${level}: action must be disable, omit or error`);
      }
      if (effort.action === 'disable' && level !== 'none') throw new ConfigError(`${location}.mapping.${level}: disable is only valid for none`);
    } else if (typeof effort !== 'string' || !effort.trim()) {
      throw new ConfigError(`${location}.mapping.${level}: expected a non-empty string or action`);
    }
  }
}

export function getDefaultModel(registry: Registry): string | undefined {
  const defaults = [...registry.values()].filter(entry => entry.model.default).map(entry => entry.model.id);
  if (defaults.length > 1) throw new ConfigError(`Multiple default models: ${defaults.join(', ')}`);
  return defaults[0];
}

export function loadRegistry(directory = join(ROOT, 'config/providers'), local = directory === join(ROOT, 'config/providers') ? readLocalFile() : ''): Registry {
  const paths = readdirSync(directory).filter(name => name.endsWith('.yaml')).sort();
  if (!paths.length) throw new ConfigError('No provider YAML files found');
  const registry: Registry = new Map();
  const providers = new Set<string>();
  for (const name of paths) {
    let config: unknown;
    try {
      const document = parseDocument(readFileSync(join(directory, name), 'utf8'), { uniqueKeys: true });
      if (document.errors.length) throw new Error('Invalid YAML');
      config = document.toJS({ maxAliasCount: 100 });
    } catch {
      throw new ConfigError(`${name}: could not read valid YAML`);
    }
    fields(config, { provider: 'object', models: 'array' }, {}, name);
    const provider = config.provider;
    fields(provider, { id: 'string', name: 'string', protocol: 'string', base_url: 'string' }, { auth: 'string', api_key_env: 'string', api_key_header: 'string' }, `${name}.provider`);
    if (provider.protocol !== 'anthropic') throw new ConfigError(`${name}: only anthropic protocol is supported`);
    const auth = provider.auth ?? 'api_key';
    if (auth === 'api_key') {
      if (typeof provider.api_key_env !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(provider.api_key_env)) {
        throw new ConfigError(`${name}: api_key_env is required for api_key auth`);
      }
      if (provider.api_key_header !== undefined && !['x-api-key', 'authorization'].includes(String(provider.api_key_header))) {
        throw new ConfigError(`${name}: api_key_header must be x-api-key or authorization`);
      }
    } else if (auth === 'claude_subscription') {
      if ('api_key_env' in provider || 'api_key_header' in provider || String(provider.base_url).replace(/\/+$/, '') !== 'https://api.anthropic.com') {
        throw new ConfigError(`${name}: subscription auth requires the official Anthropic URL and no api_key_env or api_key_header`);
      }
    } else if (auth === 'claude_native') {
      if (String(provider.base_url).replace(/\/+$/, '') !== 'https://api.anthropic.com' || provider.api_key_env !== 'ANTHROPIC_API_KEY' || 'api_key_header' in provider) {
        throw new ConfigError(`${name}: native auth requires the official Anthropic URL, api_key_env: ANTHROPIC_API_KEY and no api_key_header`);
      }
    } else throw new ConfigError(`${name}: unsupported auth type`);
    let url: URL;
    try { url = new URL(String(provider.base_url)); } catch { throw new ConfigError(`${name}: invalid base_url`); }
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
      throw new ConfigError(`${name}: base_url must be an HTTP(S) URL without credentials, query or fragment`);
    }
    const providerId = String(provider.id);
    if (providers.has(providerId)) throw new ConfigError(`${name}: duplicate provider ID ${providerId}`);
    providers.add(providerId);
    const models = config.models as unknown[];
    if (!models.length) throw new ConfigError(`${name}: models must not be empty`);
    for (const [index, model] of models.entries()) {
      const location = `${name}.models[${index}]`;
      fields(model, { id: 'string', upstream_model: 'string', display_name: 'string' }, { description: 'string', default: 'boolean', auto_mode_only: 'boolean', context: 'object', reasoning: 'object' }, location);
      if (model.auto_mode_only === true && (model.default === true || auth !== 'claude_native' || model.id !== model.upstream_model)) {
        throw new ConfigError(`${location}: auto_mode_only requires a non-default native model with matching model IDs`);
      }
      if (model.context !== undefined) {
        fields(model.context, { window: 'integer' }, { auto_compact_threshold: 'integer' }, `${location}.context`);
        if (Number(model.context.auto_compact_threshold ?? model.context.window) > Number(model.context.window)) {
          throw new ConfigError(`${location}: auto_compact_threshold exceeds window`);
        }
      }
      if (model.reasoning !== undefined) validateReasoning(model.reasoning, `${location}.reasoning`);
      const modelId = String(model.id);
      if (registry.has(modelId)) throw new ConfigError(`${location}: duplicate model ID ${modelId}`);
      registry.set(modelId, { provider: provider as unknown as Provider, model: model as unknown as Model });
    }
  }
  for (const profile of parseProfiles(local)) {
    const { id, base_url, upstream_model, display_name, context_window } = profile;
    if (providers.has(id) || registry.has(id)) throw new ConfigError(`Duplicate local ID: ${id}`);
    registry.set(id, {
      provider: { id, name: 'Local', protocol: 'anthropic', base_url: localBaseUrl(base_url), auth: 'none' },
      model: { id, upstream_model, display_name: display_name ?? upstream_model, context: context_window ? { window: context_window } : undefined },
    });
  }
  getDefaultModel(registry);
  return new Map([...registry].toSorted(([left], [right]) =>
    Number(left.startsWith('O_')) - Number(right.startsWith('O_')),
  ));
}

export const LOCAL_FILE = join(ROOT, 'config/providers.local.yaml');

export interface LocalProfile {
  id: string;
  base_url: string;
  upstream_model: string;
  display_name?: string;
  context_window?: number;
}

export function readLocalFile(path = LOCAL_FILE): string {
  try {
    if (!lstatSync(path).isFile()) throw new ConfigError('Expected regular file');
    return readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
    throw new ConfigError(`Cannot read regular file: ${path}`);
  }
}

export function localBaseUrl(value: string): string {
  const url = URL.parse(value);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || /[?#]/.test(value)) {
    throw new ConfigError('Expected HTTP(S) server URL without credentials, query or fragment');
  }
  return url.href.replace(/\/+$/, '').replace(/\/v1$/, '');
}

export function parseProfiles(source: string): LocalProfile[] {
  if (!source.trim()) return [];
  let data: unknown;
  try {
    const document = parseDocument(source);
    if (document.errors.length || document.warnings.length) throw new Error();
    data = document.toJS({ maxAliasCount: 0 });
  } catch {
    throw new ConfigError('Invalid providers.local.yaml');
  }
  fields(data, { profiles: 'array' }, {}, LOCAL_FILE);
  const profiles = data.profiles as unknown[];
  for (const [index, profile] of profiles.entries()) {
    const location = `profiles[${index}]`;
    fields(profile, { id: 'string', base_url: 'string', upstream_model: 'string' },
      { display_name: 'string', context_window: 'integer' }, location);
    if (!/^local-[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(String(profile.id))) {
      throw new ConfigError(`${location}: use an ID like local-example`);
    }
    localBaseUrl(String(profile.base_url));
  }
  return profiles as LocalProfile[];
}
