import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseYamlDocument } from '@loopwright/taskpack';
import { compileStrictSocketDenySeccompBpf } from '../src/evaluator.js';

/**
 * Feasibility probe for `native_os` under `deviceOwnership: host`. The fixture is the
 * deliverable: probe.sh (JSON lines) and pod.yaml (the target Pod profile). This file proves the
 * probe's own fidelity, holds the measured cluster outcome, and runs the probe locally on Linux
 * hosts that have bubblewrap as local evidence only. The cluster run is the qualification.
 */
const PROBE_DIR = fileURLToPath(new URL('./fixtures/bwrap-namespace-probe/', import.meta.url)).replace('/.test-build/', '/');
const PROBE_SCRIPT = join(PROBE_DIR, 'probe.sh');
const PROBE_POD = join(PROBE_DIR, 'pod.yaml');
const SH = '/bin/sh';

export const PROBE_VERDICTS = [
  'namespaces_ok',
  'namespaces_blocked',
  'netns_blocked',
  'other_ns_blocked',
  'seccomp_blocked',
  'partial',
  'bwrap_unavailable',
] as const;
export type ProbeVerdict = typeof PROBE_VERDICTS[number];

export interface ProbeAttemptLine {
  readonly attempt: string;
  readonly ok: boolean;
  readonly exit: number;
  readonly errno: string;
  readonly message: string;
}

/**
 * Measured result under the target Pod profile. Recorded from the operator's run of pod.yaml;
 * see probe.sh's header for what each verdict means for the feature. `differential` holds the
 * diagnostics that are not part of the verdict (a second namespace without PodSecurity admission).
 */
export const RECORDED_PROBE_OUTCOME: Readonly<{
  readonly status: 'pending' | 'recorded';
  readonly verdict?: ProbeVerdict;
  readonly measuredAt?: string;
  readonly environment?: Readonly<Record<string, string>>;
  readonly firstFailingAttempt?: Pick<ProbeAttemptLine, 'attempt' | 'errno' | 'message'>;
  readonly failingAttempts?: readonly string[];
  readonly differential?: readonly string[];
  readonly caveat?: string;
  readonly evidence?: readonly string[];
}> = Object.freeze({
  status: 'recorded',
  verdict: 'namespaces_blocked',
  measuredAt: '2026-12-01',
  environment: Object.freeze({
    cluster: 'kind v0.33.0 cluster lw-bwrap-probe on a developer Linux host (not the production GPU node)',
    hostKernel: '6.17.0-23-generic (Ubuntu-family sysctls: kernel.unprivileged_userns_clone=1, kernel.apparmor_restrict_unprivileged_userns=1)',
    kubernetes: 'v1.37.0',
    containerRuntime: 'containerd 2.3.4 (kind node image Debian 13)',
    podSecurityAdmission: 'namespace lw-bwrap-probe enforces pod-security.kubernetes.io/enforce=restricted (+audit, +warn, version latest); pod.yaml admitted unchanged',
    pod: 'phase Succeeded, probe exit 0, 13 JSON lines',
    containerContext: 'uid/gid 65532, x86_64, CapEff=0 CapBnd=0, NoNewPrivs=1, Seccomp=2 (1 filter), apparmor_profile=unconfined, user.max_user_namespaces=124231, landlock abi unprobed (sysfs path does not exist; syscall not probed), bwrap 0.8.0 via the apt bootstrap',
  }),
  firstFailingAttempt: Object.freeze({
    attempt: 'negotiate-probe',
    errno: 'EPERM',
    message: 'bwrap: No permissions to create new namespace, likely because the kernel does not allow non-privileged user namespaces. See <https://deb.li/bubblewrap> or <file:///usr/share/doc/bubblewrap/README.Debian.gz>.',
  }),
  failingAttempts: Object.freeze([
    'negotiate-probe', 'unshare-all-share-net', 'userns-mount-proc-dev', 'seccomp-fd3-allowall',
    'seccomp-fd3-strict', 'stage-a-exact-shape', 'stage-b-exact-shape',
  ]),
  differential: Object.freeze([
    'Variant A, same manifest with seccompProfile Unconfined (pod + container) in a namespace without PodSecurity enforcement: namespace creation proceeds; bwrap then fails at "loopback: Failed RTM_NEWADDR: Operation not permitted" (negotiate-probe and every seccomp/stage attempt, EPERM) and "setting up uid map: Permission denied" (unshare-all-share-net and userns-mount-proc-dev, EACCES); summary still namespaces_blocked.',
    'Variant B, A plus container appArmorProfile.type Unconfined: identical to A. On Ubuntu 6.8+ with kernel.apparmor_restrict_unprivileged_userns=1, unconfined processes creating a user namespace are restricted by the host unprivileged_userns AppArmor transition, so Variant B remained identical to Variant A.',
    'The restricted namespace refused variant A (PodSecurity restricted:latest forbids seccompProfile.type Unconfined), so a restricted Pod cannot relax seccomp to Unconfined (though PSA restricted permits a node-installed Localhost seccomp profile if evaluated on a bare-metal GPU node in the future).',
    'Conclusion: RuntimeDefault seccomp is the PSA restricted-enforced barrier that blocks clone(CLONE_NEWUSER); even when seccomp is relaxed, the host unprivileged_userns AppArmor transition on Ubuntu 6.8+ still blocks bwrap user-namespace setup. native_os cannot run under the restricted profile; stage 2 (deviceOwnership, relay block, runner inline, isolation producer) is not implemented.',
  ]),
  caveat: 'Measured on a kind cluster on a developer Linux host; the production GPU node was not measured.',
  evidence: Object.freeze([
    'packages/hardware-runner/test/fixtures/bwrap-namespace-probe/evidence/restricted-probe-output.jsonl',
    'packages/hardware-runner/test/fixtures/bwrap-namespace-probe/evidence/diag-a-seccomp-unconfined.jsonl',
    'packages/hardware-runner/test/fixtures/bwrap-namespace-probe/evidence/diag-b-seccomp-apparmor-unconfined.jsonl',
  ]),
});

function runProbe(env: Readonly<Record<string, string>>): readonly ProbeAttemptLine[] {
  const res = spawnSync(SH, [PROBE_SCRIPT], {
    encoding: 'buffer',
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', TMPDIR: process.env.TMPDIR, ...env },
    timeout: 180_000,
    maxBuffer: 1_048_576,
  });
  const stdout = res.stdout.toString('utf8');
  assert.equal(res.status, 0, `probe exited ${res.status}: ${res.stderr.toString('utf8').slice(0, 500)}`);
  const logPath = join(env.PROBE_OUT_DIR!, 'bwrap-probe.jsonl');
  assert.equal(readFileSync(logPath, 'utf8'), stdout, 'probe.sh must mirror stdout into its emptyDir log');
  return stdout.split('\n').filter(line => line.length > 0).map(line => JSON.parse(line) as ProbeAttemptLine);
}

function summaryOf(lines: readonly ProbeAttemptLine[]): ProbeAttemptLine {
  const summary = lines.find(line => line.attempt === 'summary');
  assert.ok(summary, 'probe must end with a summary line');
  return summary;
}

function verdictOf(summary: ProbeAttemptLine): ProbeVerdict {
  const match = /^verdict=(\S+) feature=(\S+)(?::|\s*$)/.exec(summary.message);
  assert.ok(match, `summary message must be verdict=<v> feature=<f>: ${summary.message}`);
  assert.ok((PROBE_VERDICTS as readonly string[]).includes(match[1]!), `unknown verdict ${match[1]}`);
  return match[1] as ProbeVerdict;
}

test('probe fixture: --emit-seccomp-bpf is byte-identical to compileStrictSocketDenySeccompBpf on x64 and arm64', () => {
  for (const arch of ['x64', 'arm64'] as const) {
    const res = spawnSync(SH, [PROBE_SCRIPT, '--emit-seccomp-bpf', arch], { encoding: 'buffer' });
    assert.equal(res.status, 0, `${arch}: ${res.stderr.toString('utf8')}`);
    assert.equal(res.stderr.byteLength, 0, `${arch}: unexpected stderr`);
    assert.ok(
      res.stdout.equals(compileStrictSocketDenySeccompBpf(arch)),
      `${arch}: the fd-3 program the probe hands to bwrap differs from the evaluator's`,
    );
  }
  const unsupported = spawnSync(SH, [PROBE_SCRIPT, '--emit-seccomp-bpf', 'riscv64'], { encoding: 'utf8' });
  assert.notEqual(unsupported.status, 0);
});

test('probe fixture: pod.yaml applies the target profile and nothing that would change the namespace answer', () => {
  const pod = parseYamlDocument(readFileSync(PROBE_POD, 'utf8')) as unknown as {
    metadata: { name: string; labels: Record<string, string> };
    spec: {
      automountServiceAccountToken: boolean;
      hostNetwork: boolean;
      hostIPC: boolean;
      hostPID: boolean;
      securityContext: Record<string, unknown>;
      containers: readonly {
        name: string;
        command: readonly string[];
        env: readonly { name: string; value: string }[];
        securityContext: Record<string, unknown>;
        volumeMounts: readonly { name: string; mountPath: string; readOnly?: boolean }[];
      }[];
      volumes: readonly Record<string, unknown>[];
    };
  };
  assert.equal(pod.metadata.name, 'bwrap-namespace-probe');
  assert.equal(pod.metadata.labels['pod-security.kubernetes.io/enforce'], 'restricted');
  const spec = pod.spec;
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.hostNetwork, false);
  assert.equal(spec.hostIPC, false);
  assert.equal(spec.hostPID, false);
  for (const context of [spec.securityContext, ...spec.containers.map(c => c.securityContext)]) {
    assert.equal(context.runAsNonRoot, true);
    assert.equal(context.seccompProfile && (context.seccompProfile as { type: string }).type, 'RuntimeDefault');
  }
  for (const container of spec.containers) {
    assert.equal(container.securityContext.allowPrivilegeEscalation, false);
    assert.deepEqual(container.securityContext.capabilities, { drop: ['ALL'] });
    assert.ok(typeof container.securityContext.runAsUser === 'number' && container.securityContext.runAsUser !== 0);
  }
  const container = spec.containers[0]!;
  assert.deepEqual([...container.command], ['/bin/sh', '/probe/probe.sh']);
  assert.equal(spec.volumes.length, container.volumeMounts.length);
  for (const volume of spec.volumes) {
    const keys = Object.keys(volume).filter(key => key !== 'name');
    assert.equal(keys.length, 1, `volume ${volume.name} must have exactly one source`);
    assert.ok(keys[0] === 'emptyDir' || keys[0] === 'configMap', `volume ${volume.name} must not be a host path (${keys[0]})`);
  }
  for (const mount of container.volumeMounts) {
    if (mount.mountPath === '/probe') assert.equal(mount.readOnly, true);
    else assert.ok(mount.mountPath === '/probe-out' || mount.mountPath === '/tmp', `unexpected mount ${mount.mountPath}`);
  }
});

test('probe fixture: without an executable bwrap the probe records bwrap_unavailable as JSON lines only', () => {
  const outDir = mkdtempSync(join(tmpdir(), 'lw-bwrap-probe-none-'));
  try {
    const lines = runProbe({ PROBE_OUT_DIR: outDir, PROBE_BWRAP: join(outDir, 'missing-bwrap'), PROBE_SKIP_APT: '1' });
    const summary = summaryOf(lines);
    assert.equal(verdictOf(summary), 'bwrap_unavailable');
    assert.equal(summary.ok, false);
    const unavailable = lines.find(line => line.attempt === 'bwrap-unavailable');
    assert.ok(unavailable);
    assert.equal(unavailable.ok, false);
    assert.equal(unavailable.errno, 'ENOENT');
    assert.ok(lines.every(line => line.attempt !== 'negotiate-probe'), 'no namespace attempt may run without bwrap');
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('probe fixture: the recorded cluster outcome is consistent with the probe vocabulary and complete', t => {
  if (RECORDED_PROBE_OUTCOME.status === 'pending') {
    t.diagnostic('bwrap-namespace-probe not yet run in the target cluster: RECORDED_PROBE_OUTCOME.status is pending');
    assert.equal(RECORDED_PROBE_OUTCOME.verdict, undefined);
    return;
  }
  const { verdict, firstFailingAttempt, failingAttempts, differential, environment, caveat, measuredAt, evidence } = RECORDED_PROBE_OUTCOME;
  assert.ok(verdict && (PROBE_VERDICTS as readonly string[]).includes(verdict));
  assert.match(measuredAt ?? '', /^\d{4}-\d{2}-\d{2}$/);
  assert.ok(environment && Object.keys(environment).length > 0, 'the measurement environment must be recorded');
  assert.ok(evidence && evidence.length > 0, 'the evidence files must be named');
  for (const evidencePath of evidence) {
    const resolvedPath = join(PROBE_DIR, 'evidence', basename(evidencePath));
    assert.ok(existsSync(resolvedPath), `missing recorded evidence file: ${evidencePath}`);
    const parsedLines = readFileSync(resolvedPath, 'utf8')
      .split('\n')
      .filter(line => line.length > 0)
      .map(line => JSON.parse(line) as ProbeAttemptLine);
    assert.equal(verdictOf(summaryOf(parsedLines)), verdict, `${evidencePath} must match recorded verdict`);
  }
  if (verdict === 'namespaces_ok') {
    assert.equal(firstFailingAttempt, undefined);
    return;
  }
  assert.ok(firstFailingAttempt, `${verdict} must record the first failing attempt`);
  assert.ok(firstFailingAttempt.attempt.length > 0 && firstFailingAttempt.message.length > 0);
  assert.ok(failingAttempts?.includes(firstFailingAttempt.attempt), 'the first failing attempt must be one of the failing attempts');
  if (verdict === 'namespaces_blocked') {
    assert.ok(failingAttempts?.includes('userns-mount-proc-dev'), 'userns-mount-proc-dev is the smallest namespace set bwrap attempts');
    assert.equal(firstFailingAttempt.errno, 'EPERM');
    assert.ok(differential?.length && differential.length > 0, 'the seccomp-versus-appArmor differential must be recorded');
    assert.ok(caveat?.includes('not measured'), 'the caveat must say what was not measured');
  }
  t.diagnostic(`bwrap-namespace-probe verdict=${verdict} at ${firstFailingAttempt.attempt} (${firstFailingAttempt.errno}): ${firstFailingAttempt.message}`);
});

test('probe fixture: local Linux run with bubblewrap is local evidence only (cluster run is the qualification)', {
  skip: process.platform !== 'linux' || !existsSync('/usr/bin/bwrap'),
}, t => {
  const outDir = mkdtempSync(join(tmpdir(), 'lw-bwrap-probe-local-'));
  try {
    const lines = runProbe({ PROBE_OUT_DIR: outDir, PROBE_BWRAP: '/usr/bin/bwrap', PROBE_SKIP_APT: '1' });
    const summary = summaryOf(lines);
    const verdict = verdictOf(summary);
    const context = lines.find(line => line.attempt === 'context');
    assert.ok(context, 'context line first');
    assert.equal(lines[0]?.attempt, 'context');
    for (const name of ['negotiate-probe', 'userns-mount-proc-dev', 'seccomp-fd3-strict', 'stage-a-exact-shape', 'stage-b-exact-shape']) {
      assert.ok(lines.some(line => line.attempt === name), `${name} must be recorded`);
    }
    assert.equal(summary.ok, verdict === 'namespaces_ok');
    t.diagnostic(`local probe verdict=${verdict} (local host, not the target Pod profile)`);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});
