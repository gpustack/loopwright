import test from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from 'yaml';
import { validateRegistry } from '../src/registry.js';
import { parseDocumentBytes } from '../src/parser.js';
import { hash } from '../src/schema.js';
import { ControllerFailure } from '../src/errors.js';
import type { Handler, TrustedRegistry } from '../src/types.js';

const COMMAND_DIGEST = hash('loopwright.dev/controller/handler/v1\0command.v1-test');

function commandHandler(parameters: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'forge-evaluate',
    version: 1,
    kind: 'check',
    implementation: 'command.v1',
    digest: { algorithm: 'sha256', hex: COMMAND_DIGEST.hex },
    parameters: {
      checkId: 'forge-evaluate',
      script: 'scripts/forge-evaluate.sh',
      args: [],
      env: {},
      toolchainPaths: [],
      timeoutMs: 600000,
      ...parameters,
    },
    capabilities: ['host_execution'],
  };
}

function registryFixture(handlers: readonly unknown[] = [commandHandler()]): Record<string, unknown> {
  return {
    apiVersion: 'loopwright.dev/v1alpha1',
    kind: 'TrustedRegistry',
    metadata: { name: 'operator' },
    spec: {
      version: 1,
      resourceVersion: 'context-1',
      handlers: structuredClone(handlers),
      roleProfiles: [],
      resources: [],
      runtimeProfiles: [],
      credentialBindings: [],
      environmentBindings: [],
      host: { localChecks: { backend: 'direct' } },
    },
  };
}

function set(value: unknown, path: readonly (string | number)[], replacement: unknown): void {
  let parent = value as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
  parent[path.at(-1)!] = replacement;
}

function refusal(mutate: (registry: Record<string, unknown>) => void): string {
  const registry = registryFixture();
  mutate(registry);
  try {
    validateRegistry(registry);
  } catch (error) {
    if (error instanceof ControllerFailure) return error.diagnostic.code;
    throw error;
  }
  return 'accepted';
}

test('validateRegistry accepts a command.v1 check handler with the F1 parameters under host.localChecks direct', () => {
  const registry = registryFixture([commandHandler({
    args: ['--json', 'kernel=rmsnorm'],
    env: { FORGEVO_KERNEL_ID: 'rmsnorm_0123456789abcdef' },
    toolchainPaths: ['toolchains/cuda/bin'],
    timeoutMs: 600000,
  })]);
  const validated = validateRegistry(registry) as TrustedRegistry;
  const handler = validated.spec.handlers[0]! as Handler;
  assert.equal(handler.implementation, 'command.v1');
  assert.equal(handler.kind, 'check');
  assert.deepEqual(handler.capabilities, ['host_execution']);
  assert.equal(handler.parameters.checkId, 'forge-evaluate');
  assert.equal(handler.parameters.script, 'scripts/forge-evaluate.sh');
  assert.deepEqual(handler.parameters.args, ['--json', 'kernel=rmsnorm']);
  assert.deepEqual(handler.parameters.env, { FORGEVO_KERNEL_ID: 'rmsnorm_0123456789abcdef' });
  assert.deepEqual(handler.parameters.toolchainPaths, ['toolchains/cuda/bin']);
  assert.equal(handler.parameters.timeoutMs, 600000);

  const roundTrippedJson = validateRegistry(JSON.parse(JSON.stringify(validated)));
  assert.deepEqual(roundTrippedJson, validated);
  const roundTrippedYaml = validateRegistry(parseDocumentBytes(Buffer.from(stringify(validated), 'utf8'), 'yaml'));
  assert.deepEqual(roundTrippedYaml, validated);
});

test('command.v1 parameters refuse unknown or missing keys with CONFIG_SCHEMA', () => {
  const cases: readonly { readonly name: string; readonly mutate: (registry: Record<string, unknown>) => void }[] = [
    { name: 'unknown parameter key', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'networkMode'], 'host') },
    { name: 'missing checkId', mutate: registry => delete (registry.spec as { handlers: { parameters: Record<string, unknown> }[] }).handlers[0]!.parameters.checkId },
    { name: 'missing timeoutMs', mutate: registry => delete (registry.spec as { handlers: { parameters: Record<string, unknown> }[] }).handlers[0]!.parameters.timeoutMs },
    { name: 'missing script', mutate: registry => delete (registry.spec as { handlers: { parameters: Record<string, unknown> }[] }).handlers[0]!.parameters.script },
  ];
  for (const item of cases) {
    assert.equal(refusal(item.mutate), 'CONFIG_SCHEMA', item.name);
  }
});

test('command.v1 env refuses reserved names, malformed names, non-strings, NUL values, and too many entries', () => {
  const envCases: readonly { readonly name: string; readonly env: unknown }[] = [
    { name: 'reserved LOOPWRIGHT_RUN_ID', env: { LOOPWRIGHT_RUN_ID: 'run-1' } },
    { name: 'reserved LOOPWRIGHT_ prefix', env: { LOOPWRIGHT_STEP_ID: 'build' } },
    { name: 'reserved PATH', env: { PATH: '/custom/bin' } },
    { name: 'reserved HOME', env: { HOME: '/tmp' } },
    { name: 'reserved TMPDIR', env: { TMPDIR: '/tmp' } },
    { name: 'reserved LANG', env: { LANG: 'en_US.UTF-8' } },
    { name: 'reserved LC_ALL', env: { LC_ALL: 'en_US.UTF-8' } },
    { name: 'reserved TERM', env: { TERM: 'xterm' } },
    { name: 'reserved GIT_CONFIG_NOSYSTEM', env: { GIT_CONFIG_NOSYSTEM: '0' } },
    { name: 'reserved GIT_CONFIG_GLOBAL', env: { GIT_CONFIG_GLOBAL: '/etc/gitconfig' } },
    { name: 'reserved GIT_TERMINAL_PROMPT', env: { GIT_TERMINAL_PROMPT: '1' } },
    { name: 'reserved GIT_ASKPASS', env: { GIT_ASKPASS: '/bin/echo' } },
    { name: 'NUL in env value', env: { FORGEVO_KERNEL_ID: 'rmsnorm\0bad' } },
    { name: 'lowercase name', env: { forgevo_kernel_id: 'x' } },
    { name: 'digit-leading name', env: { '1FORGE': 'x' } },
    { name: 'lowercase letter in tail', env: { FORGEVO_kernel: 'x' } },
    { name: 'overlong name', env: { ['A'.repeat(65)]: 'x' } },
    { name: 'non-string value', env: { FORGEVO_KERNEL_ID: 3 } },
    { name: 'null value', env: { FORGEVO_KERNEL_ID: null } },
    { name: 'thirty-three entries', env: Object.fromEntries(Array.from({ length: 33 }, (_, i) => ['FORGEVO_' + i, String(i)])) },
    { name: 'array env', env: [] },
    { name: 'null env', env: null },
  ];
  for (const item of envCases) {
    assert.equal(refusal(registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'env'], item.env)), 'CONFIG_SCHEMA', item.name);
  }
});

test('command.v1 args, toolchainPaths, script, and timeoutMs refuse out-of-bounds values', () => {
  const cases: readonly { readonly name: string; readonly mutate: (registry: Record<string, unknown>) => void }[] = [
    { name: 'sixty-five args', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'args'], Array.from({ length: 65 }, (_, i) => 'arg-' + i)) },
    { name: 'non-string arg', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'args'], [3]) },
    { name: 'NUL in arg', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'args'], ['--flag\0bad']) },
    { name: 'thirty-three toolchainPaths', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'toolchainPaths'], Array.from({ length: 33 }, (_, i) => 'toolchains/' + i)) },
    { name: 'absolute script', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'script'], '/etc/passwd') },
    { name: 'escaping script', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'script'], '../forge-evaluate.sh') },
    { name: 'empty script', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'script'], '') },
    { name: 'timeout below range', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'timeoutMs'], 999) },
    { name: 'timeout above range', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'timeoutMs'], 3600001) },
    { name: 'timeout not an integer', mutate: registry => set(registry, ['spec', 'handlers', 0, 'parameters', 'timeoutMs'], 600000.5) },
    { name: 'wrong kind', mutate: registry => set(registry, ['spec', 'handlers', 0, 'kind'], 'agent') },
  ];
  for (const item of cases) {
    assert.equal(refusal(item.mutate), 'CONFIG_SCHEMA', item.name);
  }
});

test('command.v1 capabilities refuse anything other than host_execution with CAPABILITY_UNSUPPORTED', () => {
  const cases: readonly { readonly name: string; readonly capabilities: unknown }[] = [
    { name: 'host_execution with read_only', capabilities: ['host_execution', 'read_only'] },
    { name: 'inert capabilities', capabilities: ['inert_bytes', 'read_only'] },
    { name: 'hardware capabilities', capabilities: ['hardware_execution', 'read_only'] },
    { name: 'empty capabilities', capabilities: [] },
    { name: 'single wrong capability', capabilities: ['host_execution_'] },
  ];
  for (const item of cases) {
    assert.equal(refusal(registry => set(registry, ['spec', 'handlers', 0, 'capabilities'], item.capabilities)), 'CAPABILITY_UNSUPPORTED', item.name);
  }
  assert.equal(refusal(registry => set(registry, ['spec', 'handlers', 0, 'id'], 'forge-evaluate2')), 'accepted');
});

test('command.v1 parameter bounds accept the limits and refuse one past them', () => {
  const atLimit = registryFixture([commandHandler({
    args: Array.from({ length: 64 }, (_, i) => 'arg-' + i),
    env: Object.fromEntries(Array.from({ length: 32 }, (_, i) => ['FORGEVO_' + i, String(i)])),
    toolchainPaths: Array.from({ length: 32 }, (_, i) => 'toolchains/' + i),
    timeoutMs: 3600000,
  })]);
  assert.ok(validateRegistry(atLimit));
  const minTimeout = registryFixture([commandHandler({ timeoutMs: 1000 })]);
  assert.ok(validateRegistry(minTimeout));
});

test('host.localChecks accepts backend direct and refuses other backends or unknown keys', () => {
  assert.equal(refusal(() => undefined), 'accepted');
  const backendCases: readonly { readonly name: string; readonly host: unknown }[] = [
    { name: 'docker backend', host: { localChecks: { backend: 'docker' } } },
    { name: 'empty backend', host: { localChecks: { backend: '' } } },
    { name: 'null backend', host: { localChecks: { backend: null } } },
    { name: 'unknown localChecks key', host: { localChecks: { backend: 'direct', runtime: 'container' } } },
    { name: 'missing localChecks', host: { attested: true } },
    { name: 'null host', host: null },
  ];
  for (const item of backendCases) {
    assert.equal(refusal(registry => set(registry, ['spec', 'host'], item.host)), 'CONFIG_SCHEMA', item.name);
  }
});

test('validateRegistry alone accepts a command.v1 handler without host; loadConfiguration owns that cross-check', () => {
  const registry = registryFixture();
  delete (registry.spec as Record<string, unknown>).host;
  const validated = validateRegistry(registry) as TrustedRegistry;
  assert.equal(validated.spec.host, undefined);
});

test('command.v1 handler ids stay unique with other check handlers', () => {
  assert.equal(refusal(registry => set(registry, ['spec', 'handlers', 1], commandHandler())), 'CONFIG_SCHEMA');
});
