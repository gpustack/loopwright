import test from 'node:test';
import assert from 'node:assert/strict';
import { stringify } from 'yaml';
import { validateRegistry } from '../src/registry.js';
import { parseDocumentBytes } from '../src/parser.js';
import { hash } from '../src/schema.js';
import { ControllerFailure } from '../src/errors.js';
import type {
  ExecPlannedRole,
  ExecProfileCommand,
  ExecRoleProfile,
  Handler,
  PlannedRole,
  RoleAdapterKind,
  RoleProfile,
  TrustedRegistry,
} from '../src/types.js';

const PI_DIGEST = hash('loopwright.dev/controller/handler/v1\0pi.agent.v1-test');

function piAgentHandler(): Record<string, unknown> {
  return {
    id: 'package.patch',
    version: 1,
    kind: 'agent',
    implementation: 'pi.agent.v1',
    digest: { algorithm: 'sha256', hex: PI_DIGEST.hex },
    parameters: { prompt: 'Produce one structured submission for the frozen candidate.', purpose: 'task' },
    capabilities: ['pi'],
  };
}

function execProfile(exec: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'author',
    adapter: 'exec',
    selection: { provider: 'openai', model: 'gpt-5', thinking: 'medium' },
    tools: ['read', 'write', 'edit'],
    runtimeRef: null,
    providerCredentialRef: null,
    mcp: null,
    exec: {
      command: ['/usr/local/bin/forgevo-author'],
      env: { FORGEVO_LLM_BASE_URL: 'https://api.example.com/v1' },
      credentialRefs: ['llm-token'],
      timeoutMs: 600000,
      ...exec,
    },
  };
}

function execRegistry(profile: Record<string, unknown> = execProfile()): Record<string, unknown> {
  return {
    apiVersion: 'loopwright.dev/v1alpha1',
    kind: 'TrustedRegistry',
    metadata: { name: 'operator' },
    spec: {
      version: 1,
      resourceVersion: 'context-1',
      handlers: [piAgentHandler()],
      roleProfiles: [structuredClone(profile)],
      resources: [],
      runtimeProfiles: [],
      credentialBindings: [{
        id: 'llm-token',
        consumer: 'exec',
        destinationRef: 'openai',
        environmentNames: ['LLM_TOKEN'],
        template: '${LLM_TOKEN}',
      }],
      environmentBindings: [],
    },
  };
}

function set(value: unknown, path: readonly (string | number)[], replacement: unknown): void {
  let parent = value as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
  parent[path.at(-1)!] = replacement;
}

function refusal(mutate: (registry: Record<string, unknown>) => void): string {
  const registry = execRegistry();
  mutate(registry);
  try {
    validateRegistry(registry);
  } catch (error) {
    if (error instanceof ControllerFailure) return error.diagnostic.code;
    throw error;
  }
  return 'accepted';
}

/** The normalized exec env is a null-prototype record, like every `record()` output. */
function pojoExec(exec: ExecProfileCommand | undefined): Record<string, unknown> {
  return exec === undefined ? {} : { ...exec, ...(exec.env !== undefined ? { env: { ...exec.env } } : {}) };
}

test('types export RoleAdapterKind exec, ExecProfileCommand, ExecRoleProfile, and ExecPlannedRole', () => {
  const adapterKind: RoleAdapterKind = 'exec';
  assert.equal(adapterKind, 'exec');
  const command: ExecProfileCommand = {
    command: ['/usr/local/bin/forgevo-author'],
    args: ['--strict'],
    env: { FORGEVO_LLM_BASE_URL: 'https://api.example.com/v1' },
    credentialRefs: ['llm-token'],
    timeoutMs: 600000,
    captureBytes: 65536,
  };
  const profile: ExecRoleProfile = {
    id: 'author',
    adapter: 'exec',
    selection: { provider: 'openai', model: 'gpt-5', thinking: 'medium' },
    tools: ['read', 'write', 'edit'],
    context: {
      mode: 'estimated_guard',
      estimator: 'lw-pi-final-json-bytes-v1',
      proofId: null,
      version: 1,
      evidence: 'estimated',
      workingWindowCeiling: 200000,
      maxRequestBytes: 524288,
      serviceMargin: 32768,
      toolReserve: 16384,
      maxOutputTokens: 65536,
    },
    runtimeRef: null,
    providerCredentialRef: null,
    mcp: null,
    exec: command,
  };
  const widenProfile: (value: ExecRoleProfile) => RoleProfile = value => value;
  const widenPlanned: (value: ExecPlannedRole) => PlannedRole = value => value;
  assert.equal(widenProfile(profile).adapter, 'exec');
  assert.equal(widenProfile(profile).exec, command);
  assert.ok(widenPlanned);
  const plannedShape: Pick<ExecPlannedRole, 'adapter' | 'providerCredentialRef' | 'exec'> = {
    adapter: 'exec',
    providerCredentialRef: null,
    exec: command,
  };
  assert.equal(plannedShape.exec.timeoutMs, 600000);
});

test('validateRegistry accepts an exec role profile beside a pi.agent.v1 handler with consumer: exec bindings', () => {
  const validated = validateRegistry(execRegistry()) as TrustedRegistry;
  const handler = validated.spec.handlers[0]! as Handler;
  assert.equal(handler.implementation, 'pi.agent.v1');
  const profile = validated.spec.roleProfiles[0]!;
  assert.equal(profile.id, 'author');
  assert.equal(profile.adapter, 'exec');
  assert.deepEqual(profile.selection, { provider: 'openai', model: 'gpt-5', thinking: 'medium' });
  assert.deepEqual(profile.tools, ['read', 'write', 'edit']);
  assert.equal(profile.runtimeRef, null);
  assert.equal(profile.providerCredentialRef, null);
  assert.equal(profile.mcp, null);
  assert.deepEqual(pojoExec(profile.exec), {
    command: ['/usr/local/bin/forgevo-author'],
    env: { FORGEVO_LLM_BASE_URL: 'https://api.example.com/v1' },
    credentialRefs: ['llm-token'],
    timeoutMs: 600000,
  });
  assert.deepEqual(profile.context, {
    mode: 'estimated_guard',
    estimator: 'lw-pi-final-json-bytes-v1',
    proofId: null,
    version: 1,
    evidence: 'estimated',
    workingWindowCeiling: 200000,
    maxRequestBytes: 524288,
    serviceMargin: 32768,
    toolReserve: 16384,
    maxOutputTokens: 65536,
  });
  assert.equal(validated.spec.credentialBindings[0]!.consumer, 'exec');

  const roundTrippedJson = validateRegistry(JSON.parse(JSON.stringify(validated)));
  assert.deepEqual(roundTrippedJson, validated);
  const roundTrippedYaml = validateRegistry(parseDocumentBytes(Buffer.from(stringify(validated), 'utf8'), 'yaml'));
  assert.deepEqual(roundTrippedYaml, validated);
});

test('exec profiles validate optional keys: context stays optional and unreferenced, args and captureBytes accepted', () => {
  const withEverything = execRegistry(execProfile({
    command: ['/usr/local/bin/forgevo-author', '--mode', 'json'],
    args: ['--attempt', '2'],
    captureBytes: 1048576,
  }));
  const validated = validateRegistry(withEverything) as TrustedRegistry;
  assert.deepEqual(pojoExec(validated.spec.roleProfiles[0]!.exec), {
    command: ['/usr/local/bin/forgevo-author', '--mode', 'json'],
    env: { FORGEVO_LLM_BASE_URL: 'https://api.example.com/v1' },
    credentialRefs: ['llm-token'],
    timeoutMs: 600000,
    captureBytes: 1048576,
    args: ['--attempt', '2'],
  });

  const withoutEnvOrCredentialRefs = execRegistry();
  delete (withoutEnvOrCredentialRefs.spec as { roleProfiles: { exec: Record<string, unknown> }[] }).roleProfiles[0]!.exec.env;
  delete (withoutEnvOrCredentialRefs.spec as { roleProfiles: { exec: Record<string, unknown> }[] }).roleProfiles[0]!.exec.credentialRefs;
  const lean = validateRegistry(withoutEnvOrCredentialRefs) as TrustedRegistry;
  assert.deepEqual(pojoExec(lean.spec.roleProfiles[0]!.exec), { command: ['/usr/local/bin/forgevo-author'], timeoutMs: 600000 });

  const withContext = execRegistry();
  set(withContext, ['spec', 'roleProfiles', 0, 'context'], {
    mode: 'estimated_guard', estimator: 'lw-pi-final-json-bytes-v1', proofId: null, version: 1, evidence: 'estimated',
    workingWindowCeiling: 100000, maxRequestBytes: 524288, serviceMargin: 32768, toolReserve: 16384, maxOutputTokens: 4096,
  });
  const withContextValidated = validateRegistry(withContext) as TrustedRegistry;
  assert.equal(withContextValidated.spec.roleProfiles[0]!.context?.maxOutputTokens, 4096);
});

test('exec profiles refuse a missing exec block, non-null runtime and credential fields, and unknown keys', () => {
  const cases: readonly { readonly name: string; readonly mutate: (registry: Record<string, unknown>) => void }[] = [
    { name: 'missing exec block', mutate: registry => delete (registry.spec as { roleProfiles: Record<string, unknown>[] }).roleProfiles[0]!.exec },
    { name: 'non-null runtimeRef', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'runtimeRef'], 'docker') },
    { name: 'non-null providerCredentialRef', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'providerCredentialRef'], 'copilot') },
    { name: 'non-null mcp', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'mcp'], {}) },
    { name: 'unknown profile key', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'runtime'], { hours: 1 }) },
    { name: 'unknown exec key', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'cwd'], '/') },
    { name: 'missing timeoutMs', mutate: registry => delete (registry.spec as { roleProfiles: { exec: Record<string, unknown> }[] }).roleProfiles[0]!.exec.timeoutMs },
    { name: 'zero timeoutMs', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'timeoutMs'], 0) },
    { name: 'timeoutMs above 3600000', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'timeoutMs'], 3600001) },
    { name: 'fractional timeoutMs', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'timeoutMs'], 1.5) },
    { name: 'missing command', mutate: registry => delete (registry.spec as { roleProfiles: { exec: Record<string, unknown> }[] }).roleProfiles[0]!.exec.command },
    { name: 'empty command', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'command'], []) },
    { name: 'null exec', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'exec'], null) },
    { name: 'exec block on delegated adapter', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'adapter'], 'delegated') },
    { name: 'exec block on pi adapter', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'adapter'], 'pi') },
    { name: 'exec block on omitted adapter', mutate: registry => delete (registry.spec as { roleProfiles: Record<string, unknown>[] }).roleProfiles[0]!.adapter },
    { name: 'NUL in command[1]', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'command'], ['/usr/local/bin/forgevo-author', 'bad\0arg']) },
    { name: 'NUL in args[0]', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'args'], ['bad\0arg']) },
  ];
  for (const item of cases) {
    assert.equal(refusal(item.mutate), 'CONFIG_SCHEMA', item.name);
  }
});

test('exec command[0] refuses relative paths, trailing slashes, NUL, and newline; entries after it may be flags', () => {
  const cases: readonly { readonly name: string; readonly command: unknown }[] = [
    { name: 'relative program', command: ['forgevo-author'] },
    { name: 'relative nested program', command: ['bin/forgevo-author'] },
    { name: 'trailing slash', command: ['/usr/local/bin/forgevo-author/'] },
    { name: 'NUL in program', command: ['/usr/local/bin/forgevo\0author'] },
    { name: 'newline in program', command: ['/usr/local/bin/forgevo-author\n'] },
    { name: 'dot-relative program', command: ['./forgevo-author'] },
    { name: 'empty program entry', command: [''] },
    { name: 'sixty-five entries', command: ['/usr/local/bin/forgevo-author', ...Array.from({ length: 64 }, (_, i) => 'arg-' + i)] },
    { name: 'non-string entry', command: ['/usr/local/bin/forgevo-author', 3] },
  ];
  for (const item of cases) {
    assert.equal(refusal(registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'command'], item.command)), 'CONFIG_SCHEMA', item.name);
  }
  assert.equal(refusal(registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'command'], ['/usr/local/bin/forgevo-author', '--mode', 'json'])), 'accepted');
});

test('exec captureBytes refuses out-of-bounds values and accepts the F2 limits', () => {
  for (const captureBytes of [1023, 1048577, 0, 65536.5]) {
    assert.equal(refusal(registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'captureBytes'], captureBytes)), 'CONFIG_SCHEMA', String(captureBytes));
  }
  for (const captureBytes of [1024, 65536, 1048576]) {
    assert.equal(refusal(registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'captureBytes'], captureBytes)), 'accepted', String(captureBytes));
  }
});

test('exec env refuses malformed names, reserved names, NUL values, and credential env collisions', () => {
  const envCases: readonly { readonly name: string; readonly env: unknown }[] = [
    { name: 'empty name', env: { '': 'x' } },
    { name: 'digit-leading name', env: { '1FORGE': 'x' } },
    { name: 'space in name', env: { 'FORGE VO': 'x' } },
    { name: 'dash in name', env: { 'FORGE-VO': 'x' } },
    { name: 'reserved PATH', env: { PATH: '/tmp' } },
    { name: 'reserved HOME', env: { HOME: '/tmp' } },
    { name: 'reserved TMPDIR', env: { TMPDIR: '/tmp' } },
    { name: 'reserved LANG', env: { LANG: 'C' } },
    { name: 'reserved LC_ALL', env: { LC_ALL: 'C' } },
    { name: 'reserved TERM', env: { TERM: 'xterm' } },
    { name: 'reserved LOOPWRIGHT_ prefix', env: { LOOPWRIGHT_CUSTOM: '1' } },
    { name: 'NUL in env value', env: { FORGEVO_LLM_BASE_URL: 'https://example.com/\0bad' } },
    { name: 'collision with bound credential env', env: { LLM_TOKEN: 'override' } },
    { name: 'null value', env: { FORGEVO_LLM_BASE_URL: null } },
    { name: 'numeric value', env: { FORGEVO_LLM_BASE_URL: 1 } },
    { name: 'array env', env: [] },
  ];
  for (const item of envCases) {
    assert.equal(refusal(registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'env'], item.env)), 'CONFIG_SCHEMA', item.name);
  }
  assert.equal(
    refusal(registry => {
      set(registry, ['spec', 'credentialBindings', 0, 'environmentNames'], ['HOME']);
      set(registry, ['spec', 'credentialBindings', 0, 'template'], '${HOME}');
    }),
    'CONFIG_SCHEMA',
    'bound exec credential cannot claim reserved HOME',
  );
  assert.equal(refusal(registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'timeoutMs'], 3600000)), 'accepted');
});

test('exec tools follow the delegated vocabulary without codemode or MCP tools', () => {
  for (const tools of [['read', 'fly'], ['codemode'], ['mcp__workspace__read_file'], ['read', 'read']]) {
    assert.equal(refusal(registry => set(registry, ['spec', 'roleProfiles', 0, 'tools'], tools)), 'CAPABILITY_UNSUPPORTED', JSON.stringify(tools));
  }
  for (const tools of [['read'], ['read', 'bash', 'write', 'edit', 'delete']]) {
    assert.equal(refusal(registry => set(registry, ['spec', 'roleProfiles', 0, 'tools'], tools)), 'accepted', JSON.stringify(tools));
  }
});

test('exec credentialRefs refuse unknown bindings and bindings that are not consumer: exec', () => {
  assert.equal(refusal(registry => set(registry, ['spec', 'roleProfiles', 0, 'exec', 'credentialRefs'], ['missing'])), 'CONFIG_REFERENCE');
  assert.equal(refusal(registry => set(registry, ['spec', 'credentialBindings', 0, 'consumer'], 'provider')), 'CONFIG_REFERENCE');
  assert.equal(refusal(registry => set(registry, ['spec', 'credentialBindings', 0, 'consumer'], 'mcp')), 'CONFIG_REFERENCE');
  assert.equal(refusal(() => undefined), 'accepted');
});

test('exec selection and profile ids validate like delegated profiles', () => {
  const cases: readonly { readonly name: string; readonly mutate: (registry: Record<string, unknown>) => void }[] = [
    { name: 'missing selection', mutate: registry => delete (registry.spec as { roleProfiles: Record<string, unknown>[] }).roleProfiles[0]!.selection },
    { name: 'unknown selection key', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'selection', 'api'], 'openai-responses') },
    { name: 'whitespace in provider', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'selection', 'provider'], 'open ai') },
    { name: 'invalid profile id', mutate: registry => set(registry, ['spec', 'roleProfiles', 0, 'id'], 'Author') },
  ];
  for (const item of cases) {
    assert.equal(refusal(item.mutate), 'CONFIG_SCHEMA', item.name);
  }
});
