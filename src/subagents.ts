import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseDocument } from 'yaml';
import { ConfigError, isObject, resolveModelId, ROOT } from './config.ts';
import type { Registry } from './config.ts';

export interface SubagentConfig { model: string; force: boolean }
export interface ModelPolicy {
  subagents: SubagentConfig;
  compaction: { model: string };
  ouroboros: { model: string };
  auto_mode: { model: string; server: 'inherit' | 'client' };
}

const MODEL_POLICY_SECTIONS = ['subagents', 'compaction', 'ouroboros', 'auto_mode'] as const;
const AUTO_MODE_UNSUPPORTED = new Set(['claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-5-5']);

export const COMPACTION_MODEL_HEADER = 'x-claude-sub-compaction-model';
export const COMPACTION_POLICY_FEATURE = 'compaction-model-policy';
export const DYNAMIC_POLICY_FEATURE = 'dynamic-model-policy';
export const DYNAMIC_POLICY_HEADER = 'x-claude-sub-dynamic-policy';

export function defaultModelPolicy(): ModelPolicy {
  return {
    subagents: { model: 'inherit', force: false },
    compaction: { model: 'inherit' },
    ouroboros: { model: 'inherit' },
    auto_mode: { model: 'inherit', server: 'inherit' },
  };
}

/** Loads shared defaults and per-PC overrides, or one explicitly selected policy file. */
export function loadModelPolicy(registry: Registry, options: { root?: string; path?: string } = {}): ModelPolicy {
  const policy = defaultModelPolicy();
  if (options.path) {
    readPolicy(resolve(options.path), false, false);
  } else {
    const directory = join(options.root ?? ROOT, 'config');
    readPolicy(join(directory, 'subagents.yaml'), true, false);
    readPolicy(join(directory, 'subagents.local.yaml'), true, true);
  }
  return policy;

  function readPolicy(path: string, optional: boolean, partial: boolean): void {
    let source: string;
    try { source = readFileSync(path, 'utf8'); }
    catch (error) {
      if (optional && error instanceof Error && 'code' in error && error.code === 'ENOENT') return;
      throw new ConfigError(`${path}: could not read model policy`);
    }
    let value: unknown;
    try {
      const document = parseDocument(source, { uniqueKeys: true });
      if (document.errors.length) throw new Error('Invalid YAML');
      if (partial && document.contents === null) return;
      value = document.toJS({ maxAliasCount: 100 });
    } catch { throw new ConfigError(`${path}: could not read valid YAML`); }
    if (!isObject(value) || (!partial && !Object.keys(value).length)) throw new ConfigError(`${path}: expected model policy sections`);
    // Existing full policy files may use model/force; local overrides use sections only.
    if (!partial && ('model' in value || 'force' in value)) {
      readSelection(value, 'subagents');
    } else {
      if (Object.keys(value).some(key => !MODEL_POLICY_SECTIONS.some(section => section === key))) {
        throw new ConfigError(`${path}: expected only ${MODEL_POLICY_SECTIONS.join(', ')} sections`);
      }
      for (const section of MODEL_POLICY_SECTIONS) {
        if (section in value) readSelection(value[section], section);
      }
    }

    function readSelection(selection: unknown, section: keyof ModelPolicy): void {
      const agent = section === 'subagents';
      const autoMode = section === 'auto_mode';
      const keys = ['model', ...(agent ? ['force'] : []), ...(autoMode ? ['server'] : [])];
      if (!isObject(selection) || Object.keys(selection).some(key => !keys.includes(key))) {
        throw new ConfigError(`${path}.${section}: expected only ${keys.join(', ')}`);
      }
      if (!partial || 'model' in selection) {
        if (typeof selection.model !== 'string' || !/^[\x21-\x7e]+$/.test(selection.model)) throw new ConfigError(`${path}.${section}: expected model (string)`);
        const model = resolveModelId(registry, selection.model);
        if (model !== 'inherit') {
          const entry = registry.get(model);
          if (!entry) {
            throw new ConfigError(`${path}.${section}: model must be inherit or a registered model ID (${[...registry.keys()].join(', ')})`);
          }
          if (section === 'auto_mode' && (!entry.model.auto_mode_only || AUTO_MODE_UNSUPPORTED.has(model))) {
            throw new ConfigError(`${path}.auto_mode: ${model} is not supported as a client classifier`);
          }
          if (section !== 'auto_mode' && entry.model.auto_mode_only) {
            throw new ConfigError(`${path}.${section}: ${model} is reserved for the auto_mode policy`);
          }
        }
        policy[section].model = model;
      }
      if (agent && (!partial || 'force' in selection)) {
        if (typeof selection.force !== 'boolean') throw new ConfigError(`${path}.${section}: expected force (boolean)`);
        policy.subagents.force = selection.force;
      }
      if (autoMode && 'server' in selection) {
        if (selection.server !== 'inherit' && selection.server !== 'client') {
          throw new ConfigError(`${path}.auto_mode: server must be inherit or client`);
        }
        policy.auto_mode.server = selection.server;
      }
    }
  }
}

export function loadSubagentConfig(registry: Registry, options: { root?: string; path?: string } = {}): SubagentConfig {
  return loadModelPolicy(registry, options).subagents;
}

export function applySubagentConfig(environment: NodeJS.ProcessEnv, config: SubagentConfig): void {
  delete environment.CLAUDE_SUB_SUBAGENT_CONFIG;
  // inherit means no override, including the user's existing Claude environment.
  if (config.model !== 'inherit') {
    environment.CLAUDE_CODE_SUBAGENT_MODEL = config.model;
    environment.CLAUDE_CODE_SUBAGENT_MODEL_FORCE = config.force ? '1' : '0';
  }
}

export function applyModelPolicy(environment: NodeJS.ProcessEnv, policy: ModelPolicy): void {
  applySubagentConfig(environment, policy.subagents);
  if (policy.auto_mode.model !== 'inherit') {
    environment.CLAUDE_CODE_AUTO_MODE_MODEL = policy.auto_mode.model;
  }
  if (policy.auto_mode.server === 'client') {
    environment.CLAUDE_CODE_AUTO_MODE_SERVER = '0';
  }
  if (policy.compaction.model !== 'inherit') {
    environment.CLAUDE_CODE_GATEWAY_HINT_HEADERS = '1';
    // Per-client selection avoids changing other sessions on the shared router.
    environment.ANTHROPIC_CUSTOM_HEADERS = `${COMPACTION_MODEL_HEADER}: ${policy.compaction.model}`;
  }
  if (policy.ouroboros.model !== 'inherit') {
    // Ouroboros owns its own internal model resolution, outside Claude's Agent tool.
    environment.OUROBOROS_CLARIFICATION_MODEL = policy.ouroboros.model;
    environment.OUROBOROS_PIN_MODELS = '1';
  }
}

export function assertSubagentVersion(version: string, config: SubagentConfig): void {
  if (config.model === 'inherit' || !config.force) return;
  assertVersion(version, 257, 'Forced subagent models');
}

export function assertModelPolicyVersion(version: string, policy: ModelPolicy): void {
  assertSubagentVersion(version, policy.subagents);
  if (policy.compaction.model !== 'inherit') assertVersion(version, 273, 'Compaction model routing');
  if (policy.auto_mode.model !== 'inherit') assertVersion(version, 302, 'Auto mode classifier model selection');
}

export function assertDynamicPolicyVersion(version: string): void {
  assertVersion(version, 304, 'Dynamic model policies');
}

function assertVersion(version: string, patch: number, feature: string): void {
  const match = /^(\d+)\.(\d+)\.(\d+)\b/.exec(version.trim());
  const parts = match?.slice(1).map(Number);
  if (!parts || parts[0]! < 2 || (parts[0] === 2 && (parts[1]! < 1 || (parts[1] === 1 && parts[2]! < patch)))) {
    throw new ConfigError(`${feature} require Claude Code >= 2.1.${patch}; update Claude Code or disable this override`);
  }
}
