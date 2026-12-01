import test from 'node:test';
import assert from 'node:assert/strict';
import { configurationFixture } from './config-fixtures.js';
import { hash } from '../src/schema.js';
import type { ControllerResult } from '../src/errors.js';
import type { LoadedConfiguration } from '../src/types.js';

const COMMAND_DIGEST = hash('loopwright.dev/controller/handler/v1\0command.v1-local-checks');
/** The fixture task carries `wallTimeMs: 600000` and the controller `drainReserveMs: 120000`. */
const DRAIN_RESERVE_MS = 120000;
const WALL_TIME_MS = 600000;

function good<T>(result: ControllerResult<T>): T {
  assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.error));
  if (!result.ok) throw new Error('expected success');
  return result.value;
}

function set(value: unknown, path: readonly (string | number)[], replacement: unknown): void {
  let parent = value as Record<string | number, unknown>;
  for (const key of path.slice(0, -1)) parent = parent[key] as Record<string | number, unknown>;
  parent[path.at(-1)!] = replacement;
}

function commandHandler(timeoutMs = WALL_TIME_MS - DRAIN_RESERVE_MS): Record<string, unknown> {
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
      timeoutMs,
    },
    capabilities: ['host_execution'],
  };
}

function execProfile(timeoutMs = WALL_TIME_MS - DRAIN_RESERVE_MS): Record<string, unknown> {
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
      timeoutMs,
    },
  };
}

async function withLocalChecksFixture(mutate: (fixture: Awaited<ReturnType<typeof configurationFixture>>) => Promise<void> | void): Promise<ControllerResult<LoadedConfiguration>> {
  const f = await configurationFixture();
  try {
    set(f.registry, ['spec', 'host'], { localChecks: { backend: 'direct' } });
    set(f.registry, ['spec', 'handlers'], [...f.registry.spec.handlers, commandHandler()]);
    set(f.registry, ['spec', 'roleProfiles'], [...f.registry.spec.roleProfiles, execProfile()]);
    await mutate(f);
    await f.save();
    return await f.load();
  } finally {
    await f.cleanup();
  }
}

test('loadConfiguration accepts a command.v1 handler and an exec profile under host.localChecks direct', async () => {
  const loaded = good(await withLocalChecksFixture(() => undefined));
  assert.equal(loaded.registry.spec.host?.localChecks?.backend, 'direct');
  assert.ok(loaded.registry.spec.handlers.some(handler => handler.implementation === 'command.v1'));
  const profile = loaded.registry.spec.roleProfiles.find(item => item.id === 'author')!;
  assert.equal(profile.adapter, 'exec');
  assert.deepEqual(profile.exec, { command: ['/usr/local/bin/forgevo-author'], timeoutMs: WALL_TIME_MS - DRAIN_RESERVE_MS });
  assert.equal(profile.runtimeRef, null);
  assert.equal(profile.providerCredentialRef, null);
  assert.equal(profile.mcp, null);
});

test('loadConfiguration accepts the registry without host.localChecks when no command.v1 handler exists', async () => {
  const f = await configurationFixture();
  try {
    set(f.registry, ['spec', 'roleProfiles'], [...f.registry.spec.roleProfiles, execProfile()]);
    await f.save();
    good(await f.load());
  } finally {
    await f.cleanup();
  }
});

test('loadConfiguration refuses a command.v1 handler without host.localChecks or with another backend', async () => {
  const cases: readonly { readonly name: string; readonly mutate: (fixture: Awaited<ReturnType<typeof configurationFixture>>) => void }[] = [
    { name: 'missing host block', mutate: f => delete (f.registry.spec as Record<string, unknown>).host },
    { name: 'missing localChecks', mutate: f => set(f.registry, ['spec', 'host'], { attested: true }) },
    { name: 'docker backend', mutate: f => set(f.registry, ['spec', 'host', 'localChecks', 'backend'], 'docker') },
    { name: 'null backend', mutate: f => set(f.registry, ['spec', 'host', 'localChecks', 'backend'], null) },
  ];
  for (const item of cases) {
    const loaded = await withLocalChecksFixture(item.mutate);
    assert.equal(loaded.ok, false, item.name);
    if (!loaded.ok) assert.equal(loaded.error.code, 'CONFIG_SCHEMA', item.name);
  }
});

test('loadConfiguration refuses a command.v1 timeoutMs that cannot fit between drainReserveMs and wallTimeMs', async () => {
  for (const timeoutMs of [WALL_TIME_MS - DRAIN_RESERVE_MS + 1, WALL_TIME_MS, WALL_TIME_MS + 1]) {
    const loaded = await withLocalChecksFixture(f => set(f.registry, ['spec', 'handlers', 4, 'parameters', 'timeoutMs'], timeoutMs));
    assert.equal(loaded.ok, false, String(timeoutMs));
    if (!loaded.ok) assert.equal(loaded.error.code, 'CONFIG_SCHEMA', String(timeoutMs));
  }
  const atTheLimit = good(await withLocalChecksFixture(f => set(f.registry, ['spec', 'handlers', 4, 'parameters', 'timeoutMs'], WALL_TIME_MS - DRAIN_RESERVE_MS)));
  assert.equal(atTheLimit.registry.spec.handlers.find(handler => handler.implementation === 'command.v1')?.parameters.timeoutMs, WALL_TIME_MS - DRAIN_RESERVE_MS);
});

test('loadConfiguration refuses an exec timeoutMs that cannot fit between drainReserveMs and wallTimeMs', async () => {
  for (const timeoutMs of [WALL_TIME_MS - DRAIN_RESERVE_MS + 1, WALL_TIME_MS]) {
    const loaded = await withLocalChecksFixture(f => set(f.registry, ['spec', 'roleProfiles', 1, 'exec', 'timeoutMs'], timeoutMs));
    assert.equal(loaded.ok, false, String(timeoutMs));
    if (!loaded.ok) assert.equal(loaded.error.code, 'CONFIG_SCHEMA', String(timeoutMs));
  }
  const atTheLimit = good(await withLocalChecksFixture(f => set(f.registry, ['spec', 'roleProfiles', 1, 'exec', 'timeoutMs'], WALL_TIME_MS - DRAIN_RESERVE_MS)));
  assert.equal(atTheLimit.registry.spec.roleProfiles.find(item => item.id === 'author')?.exec?.timeoutMs, WALL_TIME_MS - DRAIN_RESERVE_MS);
});

test('loadConfiguration refuses a command.v1 handler whose schema is invalid before the budget check', async () => {
  const loaded = await withLocalChecksFixture(f => set(f.registry, ['spec', 'handlers', 4, 'parameters', 'env'], { LOOPWRIGHT_RUN_ID: 'run-1' }));
  assert.equal(loaded.ok, false);
  if (!loaded.ok) assert.equal(loaded.error.code, 'CONFIG_SCHEMA');

  const overMaxExec = await withLocalChecksFixture(f => {
    set(f.config, ['spec', 'task', 'spec', 'budgets', 'wallTimeMs'], 10_000_000);
    set(f.registry, ['spec', 'roleProfiles', 1, 'exec', 'timeoutMs'], 3_600_001);
  });
  assert.equal(overMaxExec.ok, false);
  if (!overMaxExec.ok) assert.equal(overMaxExec.error.code, 'CONFIG_SCHEMA');
});
