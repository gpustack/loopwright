import { isAbsolute } from 'node:path';
import { isIP } from 'node:net';
import { EXEC_LIMITS, LOCAL_CHECK_ENV_NAMES, LOCAL_CHECK_LIMITS, digestArtifact, isLocalCheckEnvName } from '@loopwright/core';
import { validateSelection } from '@loopwright/agent-pi/catalog';
import { isExternalMcpToolName } from '@loopwright/agent-pi/mcp';
import { CONTROLLER_API_VERSION, type TrustedRegistry, type RoleProfile, type Handler, type Implementation, type GateEndpoint, type PublicationEndpoint, type ExecProfileCommand } from './types.js';
import { EXEC_RESERVED_ENV_NAMES } from './exec-role.js';
import { digestValue, id, integer, isRecord, list, record, same, text, type Scalar } from './schema.js';
import { template } from './interpolation.js';
import { refuse, type ControllerDiagnostic } from './errors.js';
import {
  EVOLVE_BLOCK_LIMITS,
  RFC6901_POINTER_PATTERN,
  isValidEvolveBlockId,
  isValidEvolveGuardPath,
} from './verifier-protocol.js';
const implementations = ['pi.agent.v1', 'pi.compact.v1', 'scope.v1', 'json-artifact.v1', 'json-keys-guard.v1', 'line-section-guard.v1', 'evolve-block-guard.v1', 'no-change.v1', 'gate.v1', 'benchmark-gate.v1', 'command.v1'];
function unique(value: readonly { readonly id: string }[], path: string): void { if (new Set(value.map(item => item.id)).size !== value.length) refuse('CONFIG_SCHEMA', path); }
function enumValue(value: unknown, values: readonly string[], path: string): void { if (typeof value !== 'string' || !values.includes(value)) refuse('CONFIG_SCHEMA', path); }
export function labelValue(value: unknown, path: string): string {
  const s = text(value, path, 128);
  if (s.length < 1 || /[\s\p{C}]/u.test(s)) refuse('CONFIG_SCHEMA', path);
  return s;
}
export function validatePiSelectionOrRefuse(selection: unknown, path: string, phase: ControllerDiagnostic['phase'] = 'configuration'): void {
  try { validateSelection(selection, path); }
  catch (err) {
    const detailCode = err && typeof err === 'object' && 'detail' in err && err.detail && typeof err.detail === 'object' && 'code' in err.detail
      ? String((err.detail as { code: unknown }).code)
      : err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
    refuse(detailCode === 'INPUT_INVALID' ? 'CONFIG_SCHEMA' : 'CAPABILITY_UNSUPPORTED', path, phase);
  }
}
export function validateHandler(raw: unknown, path: string): Handler {
  const value = record(raw, ['id', 'version', 'digest', 'kind', 'implementation', 'parameters', 'capabilities'], path);
  id(value.id, path + '/id'); integer(value.version, 1, 1, path + '/version'); digestValue(value.digest, path + '/digest');
  if (typeof value.implementation !== 'string' || !implementations.includes(value.implementation)) refuse('CAPABILITY_UNSUPPORTED', path + '/implementation');
  const implementation = value.implementation as Implementation, agent = implementation.startsWith('pi.');
  if (value.kind !== (agent ? 'agent' : 'check')) refuse('CONFIG_SCHEMA', path + '/kind');
  const capabilities = list(value.capabilities, path + '/capabilities').map(item => text(item, path + '/capabilities', 64));
  const expected = agent
    ? implementation === 'pi.compact.v1' ? ['pi', 'compaction'] : ['pi']
    : implementation === 'gate.v1' ? ['external_service', 'read_only']
    : implementation === 'benchmark-gate.v1' ? ['hardware_execution', 'read_only']
    : implementation === 'command.v1' ? ['host_execution']
    : ['inert_bytes', 'read_only'];
  if (!same(capabilities, expected)) refuse('CAPABILITY_UNSUPPORTED', path + '/capabilities');
  if (implementation === 'pi.agent.v1') {
    const parameters = record(value.parameters, ['prompt', 'purpose'], path + '/parameters'); text(parameters.prompt, path + '/parameters/prompt'); enumValue(parameters.purpose, ['task', 'review'], path + '/parameters/purpose');
  } else if (implementation === 'pi.compact.v1') record(value.parameters, [], path + '/parameters');
  else if (implementation === 'gate.v1') {
    const parameters = record(value.parameters, ['checkId', 'endpointRef', 'gateId'], path + '/parameters');
    id(parameters.checkId, path + '/parameters/checkId'); id(parameters.endpointRef, path + '/parameters/endpointRef'); text(parameters.gateId, path + '/parameters/gateId', 128);
  } else if (implementation === 'benchmark-gate.v1') {
    if (!isRecord(value.parameters)) refuse('CONFIG_SCHEMA', path + '/parameters');
    const hasMaxPreemptions = Object.hasOwn(value.parameters, 'maxPreemptions');
    const parameters = record(
      value.parameters,
      ['checkId', 'endpointRef', 'gateId', 'heldOutWorkloadId', ...(hasMaxPreemptions ? ['maxPreemptions' as const] : [])],
      path + '/parameters',
    );
    id(parameters.checkId, path + '/parameters/checkId');
    id(parameters.endpointRef, path + '/parameters/endpointRef');
    const gateId = text(parameters.gateId, path + '/parameters/gateId', 128);
    if (gateId.length < 1 || gateId.trim() !== gateId || !/^[\x20-\x7E]+$/.test(gateId)) {
      refuse('CONFIG_SCHEMA', path + '/parameters/gateId');
    }
    id(parameters.heldOutWorkloadId, path + '/parameters/heldOutWorkloadId');
    if (hasMaxPreemptions) integer(parameters.maxPreemptions, 0, 16, path + '/parameters/maxPreemptions');
  } else if (implementation === 'command.v1') {
    const parameters = record(value.parameters, ['checkId', 'script', 'args', 'env', 'toolchainPaths', 'timeoutMs'], path + '/parameters');
    id(parameters.checkId, path + '/parameters/checkId');
    if (!digestArtifact(text(parameters.script, path + '/parameters/script', 1024), new Uint8Array()).ok) refuse('CONFIG_SCHEMA', path + '/parameters/script');
    list(parameters.args, path + '/parameters/args', 64).forEach((item, index) => {
      const arg = text(item, `${path}/parameters/args/${index}`);
      if (arg.includes('\0')) refuse('CONFIG_SCHEMA', `${path}/parameters/args/${index}`);
    });
    if (!isRecord(parameters.env)) refuse('CONFIG_SCHEMA', path + '/parameters/env');
    const envEntries = Object.entries(parameters.env);
    if (envEntries.length > 32) refuse('CONFIG_SCHEMA', path + '/parameters/env');
    for (const [name, raw] of envEntries) {
      if (!isLocalCheckEnvName(name) || LOCAL_CHECK_ENV_NAMES.includes(name) || typeof raw !== 'string' || raw.length > 16384 || raw.includes('\0')) {
        refuse('CONFIG_SCHEMA', `${path}/parameters/env/${name}`);
      }
    }
    const toolchainPaths = list(parameters.toolchainPaths, path + '/parameters/toolchainPaths', 32);
    toolchainPaths.forEach((item, index) => {
      if (!digestArtifact(text(item, `${path}/parameters/toolchainPaths/${index}`, 1024), new Uint8Array()).ok) refuse('CONFIG_SCHEMA', `${path}/parameters/toolchainPaths/${index}`);
    });
    integer(parameters.timeoutMs, LOCAL_CHECK_LIMITS.timeoutMsMin, LOCAL_CHECK_LIMITS.timeoutMsMax, path + '/parameters/timeoutMs');
  } else if (implementation === 'json-keys-guard.v1') {
    const parameters = record(value.parameters, ['checkId', 'path', 'allowedPointers'], path + '/parameters');
    id(parameters.checkId, path + '/parameters/checkId');
    if (!digestArtifact(text(parameters.path, path + '/parameters/path', 1024), new Uint8Array()).ok) refuse('CONFIG_SCHEMA', path + '/parameters/path');
    const pointers = list(parameters.allowedPointers, path + '/parameters/allowedPointers', 128).map((item, idx) => text(item, `${path}/parameters/allowedPointers/${idx}`, 256));
    if (pointers.length < 1 || pointers.some(ptr => !RFC6901_POINTER_PATTERN.test(ptr))) refuse('CONFIG_SCHEMA', path + '/parameters/allowedPointers');
  } else if (implementation === 'line-section-guard.v1') {
    const parameters = record(value.parameters, ['checkId', 'path', 'startMarker', 'endMarker'], path + '/parameters');
    id(parameters.checkId, path + '/parameters/checkId');
    if (!digestArtifact(text(parameters.path, path + '/parameters/path', 1024), new Uint8Array()).ok) refuse('CONFIG_SCHEMA', path + '/parameters/path');
    const startMarker = text(parameters.startMarker, path + '/parameters/startMarker', 256);
    const endMarker = text(parameters.endMarker, path + '/parameters/endMarker', 256);
    if (
      startMarker.length < 1 ||
      endMarker.length < 1 ||
      startMarker === endMarker ||
      /[\r\n]/.test(startMarker) ||
      /[\r\n]/.test(endMarker)
    ) {
      refuse('CONFIG_SCHEMA', path + '/parameters');
    }
  } else if (implementation === 'evolve-block-guard.v1') {
    if (!isRecord(value.parameters)) refuse('CONFIG_SCHEMA', path + '/parameters');
    const hasAllowedBlockIds = Object.hasOwn(value.parameters, 'allowedBlockIds');
    const hasMaxBlockBytes = Object.hasOwn(value.parameters, 'maxBlockBytes');
    const parameters = record(
      value.parameters,
      [
        'checkId',
        'files',
        ...(hasAllowedBlockIds ? ['allowedBlockIds' as const] : []),
        ...(hasMaxBlockBytes ? ['maxBlockBytes' as const] : []),
      ],
      path + '/parameters',
    );
    id(parameters.checkId, path + '/parameters/checkId');
    const files = list(parameters.files, path + '/parameters/files', EVOLVE_BLOCK_LIMITS.maxFiles).map((item, idx) =>
      text(item, `${path}/parameters/files/${idx}`, 1024),
    );
    if (files.length < 1) refuse('CONFIG_SCHEMA', path + '/parameters/files');
    const seenFiles = new Set<string>();
    for (let idx = 0; idx < files.length; idx++) {
      const file = files[idx]!;
      const folded = file.normalize('NFC').toLowerCase();
      if (!isValidEvolveGuardPath(file) || seenFiles.has(folded)) {
        refuse('CONFIG_SCHEMA', `${path}/parameters/files/${idx}`);
      }
      seenFiles.add(folded);
    }
    if (hasAllowedBlockIds) {
      const allowedBlockIds = list(
        parameters.allowedBlockIds,
        path + '/parameters/allowedBlockIds',
        EVOLVE_BLOCK_LIMITS.maxAllowedBlockIds,
      ).map((item, idx) => text(item, `${path}/parameters/allowedBlockIds/${idx}`, EVOLVE_BLOCK_LIMITS.maxBlockIdLength));
      if (allowedBlockIds.length < 1) refuse('CONFIG_SCHEMA', path + '/parameters/allowedBlockIds');
      const seenBlockIds = new Set<string>();
      for (let idx = 0; idx < allowedBlockIds.length; idx++) {
        const blockId = allowedBlockIds[idx]!;
        if (!isValidEvolveBlockId(blockId) || seenBlockIds.has(blockId)) {
          refuse('CONFIG_SCHEMA', `${path}/parameters/allowedBlockIds/${idx}`);
        }
        seenBlockIds.add(blockId);
      }
    }
    if (hasMaxBlockBytes) {
      integer(parameters.maxBlockBytes, 1, Number.MAX_SAFE_INTEGER, path + '/parameters/maxBlockBytes');
    }
  } else {
    const fields = implementation === 'json-artifact.v1' ? ['checkId', 'path', 'required', 'equals'] : ['checkId'];
    const parameters = record(value.parameters, fields, path + '/parameters');
    if (parameters.checkId !== null) id(parameters.checkId, path + '/parameters/checkId');
    if (implementation === 'json-artifact.v1') {
      if (parameters.checkId === null || !digestArtifact(text(parameters.path, path + '/parameters/path', 1024), new Uint8Array()).ok) refuse('CONFIG_SCHEMA', path + '/parameters');
      const required = list(parameters.required, path + '/parameters/required').map(item => text(item, path + '/parameters/required', 256));
      if (new Set(required).size !== required.length) refuse('CONFIG_SCHEMA', path + '/parameters/required');
      if (!parameters.equals || typeof parameters.equals !== 'object' || Array.isArray(parameters.equals) || Object.keys(parameters.equals).length > 128) refuse('CONFIG_SCHEMA', path + '/parameters/equals');
      for (const [key, scalar] of Object.entries(parameters.equals)) if (key.length > 256 || scalar !== null && !['string', 'boolean', 'number'].includes(typeof scalar) || typeof scalar === 'number' && !Number.isSafeInteger(scalar as Scalar)) refuse('CONFIG_SCHEMA', path + '/parameters/equals');
    }
  }
  return raw as Handler;
}
function context(raw: unknown, path: string): RoleProfile['context'] {
  const keys = ['mode', 'estimator', 'proofId', 'version', 'evidence', 'workingWindowCeiling', 'maxRequestBytes', 'serviceMargin', 'toolReserve', 'maxOutputTokens'];
  const hasMode = raw !== null && typeof raw === 'object' && Object.hasOwn(raw, 'mode');
  const value = record(raw, hasMode ? keys : keys.filter(key => key !== 'mode'), path);
  if (!hasMode) value.mode = 'proven_bound';
  enumValue(value.mode, ['proven_bound', 'estimated_guard'], path + '/mode');
  if (value.estimator !== 'lw-pi-final-json-bytes-v1' || value.proofId !== null || value.version !== 1 || value.evidence !== 'estimated') refuse('CAPABILITY_UNSUPPORTED', path);
  integer(value.workingWindowCeiling, 1, 16777216, path); integer(value.maxRequestBytes, 1, 16777216, path); integer(value.serviceMargin, 32768, Number.MAX_SAFE_INTEGER, path);
  integer(value.toolReserve, 16384, Number.MAX_SAFE_INTEGER, path); integer(value.maxOutputTokens, 1, 262144, path);
  return { ...value } as unknown as RoleProfile['context'];
}
function mcp(raw: unknown, tools: readonly string[], path: string): void {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse('CONFIG_SCHEMA', path);
  const http = Object.hasOwn(raw, 'transport');
  const value = record(raw, http ? ['serverId', 'transport', 'destinationRef', 'endpoint', 'approvedAddresses', 'credentialRef', 'names', 'effects', 'idleTimeoutSeconds', 'absoluteTimeoutSeconds'] : ['serverId', 'scriptDigest', 'names', 'effects', 'idleTimeoutSeconds', 'absoluteTimeoutSeconds'], path);
  if (value.serverId !== 'workspace') refuse('CAPABILITY_UNSUPPORTED', path);
  const names = list(value.names, path + '/names', 1), effects = list(value.effects, path + '/effects', 1);
  if (names.length !== effects.length || names.some((name, index) => name !== 'mcp__workspace__read_file' || effects[index] !== 'read_only') || tools.includes('mcp__workspace__read_file') !== (names.length === 1)) refuse('CAPABILITY_UNSUPPORTED', path);
  const idle = integer(value.idleTimeoutSeconds, 1, 2, path); integer(value.absoluteTimeoutSeconds, idle, 10, path);
  if (!http) { digestValue(value.scriptDigest, path + '/scriptDigest'); return; }
  if (value.transport !== 'sessionless-http-json-v1') refuse('CAPABILITY_UNSUPPORTED', path);
  id(value.destinationRef, path + '/destinationRef'); id(value.credentialRef, path + '/credentialRef');
  const endpoint = text(value.endpoint, path + '/endpoint', 1024), addresses = list(value.approvedAddresses, path + '/approvedAddresses', 4).map(item => text(item, path + '/approvedAddresses', 64));
  if (addresses.length < 1 || new Set(addresses).size !== addresses.length || addresses.some(address => !isIP(address) || address !== address.toLowerCase() || address.startsWith('::ffff:') || isIP(address) === 6 && new URL('http://[' + address + ']/').hostname !== '[' + address + ']')) refuse('CONFIG_SCHEMA', path);
  let url: URL; try { url = new URL(endpoint); } catch { refuse('CONFIG_SCHEMA', path); }
  if (url.href !== endpoint || url.username || url.password || url.hash || url.search || url.pathname !== '/mcp') refuse('CONFIG_SCHEMA', path);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && url.hostname === '127.0.0.1' && url.port && addresses.every(address => address === '127.0.0.1'))) refuse('CAPABILITY_UNSUPPORTED', path);
  if (url.protocol === 'https:' && (isIP(url.hostname) || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(url.hostname) || url.hostname.includes('..') || url.hostname.endsWith('.'))) refuse('CAPABILITY_UNSUPPORTED', path);
}
const ROLE_LIMIT_KEYS = [
  'promptBytes', 'diagnosticBytes', 'responseBytes', 'frameBytes', 'eventBytes', 'eventQueue',
  'eventQueueBytes', 'pendingResponseBytes', 'toolArgsBytes', 'toolResultBytes', 'sessionBytes',
  'artifactBytes', 'candidateEntries', 'fileBytes', 'toolWallMs', 'requests', 'operations', 'checkpoints',
] as const;
function roleLimits(raw: unknown, path: string): NonNullable<RoleProfile['limits']> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse('CONFIG_SCHEMA', path);
  const keys = Object.keys(raw);
  if (keys.some(key => !ROLE_LIMIT_KEYS.includes(key as (typeof ROLE_LIMIT_KEYS)[number]))) refuse('CONFIG_SCHEMA', path);
  const value = record(raw, keys, path);
  for (const key of keys) integer(value[key], 1, Number.MAX_SAFE_INTEGER, path + '/' + key);
  return value as unknown as NonNullable<RoleProfile['limits']>;
}
const DEFAULT_DELEGATED_CONTEXT: RoleProfile['context'] = Object.freeze({
  mode: 'estimated_guard' as const,
  estimator: 'lw-pi-final-json-bytes-v1' as const,
  proofId: null,
  version: 1 as const,
  evidence: 'estimated' as const,
  workingWindowCeiling: 200000,
  maxRequestBytes: 524288,
  serviceMargin: 32768,
  toolReserve: 16384,
  maxOutputTokens: 65536,
});
function execCommand(raw: unknown, path: string): ExecProfileCommand {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) refuse('CONFIG_SCHEMA', path);
  const hasArgs = Object.hasOwn(raw, 'args'), hasEnv = Object.hasOwn(raw, 'env'), hasCredentialRefs = Object.hasOwn(raw, 'credentialRefs'), hasCaptureBytes = Object.hasOwn(raw, 'captureBytes');
  const value = record(raw, ['command', 'timeoutMs', ...(hasArgs ? ['args' as const] : []), ...(hasEnv ? ['env' as const] : []), ...(hasCredentialRefs ? ['credentialRefs' as const] : []), ...(hasCaptureBytes ? ['captureBytes' as const] : [])], path);
  const command = list(value.command, path + '/command', EXEC_LIMITS.commandEntriesMax);
  if (command.length < EXEC_LIMITS.commandEntriesMin) refuse('CONFIG_SCHEMA', path + '/command');
  const entries = command.map((item, index) => {
    const entry = text(item, `${path}/command/${index}`, 4096);
    if (entry.includes('\0')) refuse('CONFIG_SCHEMA', `${path}/command/${index}`);
    return entry;
  });
  const program = entries[0]!;
  if (!isAbsolute(program) || /[\0\r\n]/.test(program) || program.endsWith('/')) refuse('CONFIG_SCHEMA', `${path}/command/0`);
  const args = hasArgs
    ? list(value.args, path + '/args', 64).map((item, index) => {
        const arg = text(item, `${path}/args/${index}`, 4096);
        if (arg.includes('\0')) refuse('CONFIG_SCHEMA', `${path}/args/${index}`);
        return arg;
      })
    : undefined;
  let env: Readonly<Record<string, string>> | undefined;
  if (hasEnv) {
    if (!isRecord(value.env)) refuse('CONFIG_SCHEMA', path + '/env');
    const rawEnv = Object.entries(value.env);
    if (rawEnv.length > 32) refuse('CONFIG_SCHEMA', path + '/env');
    const checkedEnv: Record<string, string> = Object.create(null) as Record<string, string>;
    for (const [name, rawValue] of rawEnv) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || name.length > 64 || EXEC_RESERVED_ENV_NAMES.includes(name) || name.startsWith('LOOPWRIGHT_')) {
        refuse('CONFIG_SCHEMA', `${path}/env/${name}`);
      }
      const checkedVal = text(rawValue, `${path}/env/${name}`, 16384);
      if (checkedVal.includes('\0')) refuse('CONFIG_SCHEMA', `${path}/env/${name}`);
      checkedEnv[name] = checkedVal;
    }
    env = checkedEnv;
  }
  const credentialRefs = hasCredentialRefs ? list(value.credentialRefs, path + '/credentialRefs', 16).map((item, index) => id(item, `${path}/credentialRefs/${index}`)) : undefined;
  if (credentialRefs !== undefined && new Set(credentialRefs).size !== credentialRefs.length) refuse('CONFIG_SCHEMA', path + '/credentialRefs');
  const timeoutMs = integer(value.timeoutMs, 1, LOCAL_CHECK_LIMITS.timeoutMsMax, path + '/timeoutMs');
  const captureBytes = hasCaptureBytes ? integer(value.captureBytes, EXEC_LIMITS.captureBytesMin, EXEC_LIMITS.captureBytesMax, path + '/captureBytes') : undefined;
  return {
    command: entries,
    ...(args !== undefined ? { args } : {}),
    ...(env !== undefined ? { env } : {}),
    ...(credentialRefs !== undefined ? { credentialRefs } : {}),
    timeoutMs,
    ...(captureBytes !== undefined ? { captureBytes } : {}),
  };
}
function role(raw: unknown, path: string): RoleProfile {
  if (!isRecord(raw)) refuse('CONFIG_SCHEMA', path);
  const hasAdapter = Object.hasOwn(raw, 'adapter'), hasContext = Object.hasOwn(raw, 'context'), hasLimits = Object.hasOwn(raw, 'limits');
  const adapterRaw = hasAdapter ? raw.adapter : 'pi';
  if (adapterRaw !== 'pi' && adapterRaw !== 'delegated' && adapterRaw !== 'exec') refuse('CONFIG_SCHEMA', path + '/adapter');
  const keys = ['id', ...(hasAdapter ? ['adapter' as const] : []), 'selection', 'tools', ...(hasContext ? ['context' as const] : []), 'runtimeRef', 'providerCredentialRef', 'mcp', ...(hasLimits ? ['limits' as const] : []), ...(adapterRaw === 'exec' ? ['exec' as const] : [])];
  const value = record(raw, keys, path);
  const checkedLimits = hasLimits ? roleLimits(value.limits, path + '/limits') : undefined;
  if (adapterRaw === 'exec') {
    id(value.id, path + '/id');
    if (value.runtimeRef !== null) refuse('CONFIG_SCHEMA', path + '/runtimeRef');
    if (value.providerCredentialRef !== null) refuse('CONFIG_SCHEMA', path + '/providerCredentialRef');
    if (value.mcp !== null) refuse('CONFIG_SCHEMA', path + '/mcp');
    const sel = record(value.selection, ['provider', 'model', 'thinking'], path + '/selection');
    const provider = labelValue(sel.provider, path + '/selection/provider');
    const model = labelValue(sel.model, path + '/selection/model');
    const thinking = labelValue(sel.thinking, path + '/selection/thinking');
    const tools = list(value.tools, path + '/tools', 8).map(item => text(item, path + '/tools', 128));
    if (new Set(tools).size !== tools.length || tools.some(name => !['read', 'bash', 'write', 'edit', 'delete'].includes(name))) refuse('CAPABILITY_UNSUPPORTED', path + '/tools');
    // Shape parity only: `context` is neither required nor read for exec roles.
    const checkedContext = hasContext && value.context !== undefined ? context(value.context, path + '/context') : DEFAULT_DELEGATED_CONTEXT;
    return {
      id: value.id as string,
      adapter: 'exec',
      selection: { provider, model, thinking },
      tools,
      context: checkedContext,
      runtimeRef: null,
      providerCredentialRef: null,
      mcp: null,
      exec: execCommand(value.exec, path + '/exec'),
      ...(checkedLimits !== undefined ? { limits: checkedLimits } : {}),
    };
  }
  if (adapterRaw === 'delegated') {
    id(value.id, path + '/id');
    if (value.runtimeRef !== null) id(value.runtimeRef, path + '/runtimeRef');
    if (value.providerCredentialRef !== null) refuse('CONFIG_SCHEMA', path + '/providerCredentialRef');
    const sel = record(value.selection, ['provider', 'model', 'thinking'], path + '/selection');
    const provider = labelValue(sel.provider, path + '/selection/provider');
    const model = labelValue(sel.model, path + '/selection/model');
    const thinking = labelValue(sel.thinking, path + '/selection/thinking');
    const tools = list(value.tools, path + '/tools', 8).map(item => text(item, path + '/tools', 128));
    if (value.mcp === null) {
      if (new Set(tools).size !== tools.length || tools.some(name => !['read', 'bash', 'write', 'edit', 'delete'].includes(name))) refuse('CAPABILITY_UNSUPPORTED', path + '/tools');
    } else {
      if (new Set(tools).size !== tools.length || tools.some(name => !['read', 'bash', 'write', 'edit', 'delete', 'codemode', 'mcp__workspace__read_file'].includes(name))) refuse('CAPABILITY_UNSUPPORTED', path + '/tools');
      mcp(value.mcp, tools, path + '/mcp');
    }
    const checkedContext = hasContext && value.context !== undefined ? context(value.context, path + '/context') : DEFAULT_DELEGATED_CONTEXT;
    return {
      id: value.id as string,
      adapter: 'delegated',
      selection: { provider, model, thinking },
      tools,
      context: checkedContext,
      runtimeRef: value.runtimeRef === null ? null : (value.runtimeRef as string),
      providerCredentialRef: null,
      mcp: value.mcp === null ? null : (value.mcp as RoleProfile['mcp']),
      ...(checkedLimits !== undefined ? { limits: checkedLimits } : {}),
    };
  }
  if (!hasContext) refuse('CONFIG_SCHEMA', path + '/context');
  id(value.id, path + '/id'); id(value.runtimeRef, path + '/runtimeRef'); if (value.providerCredentialRef !== null) id(value.providerCredentialRef, path + '/providerCredentialRef');
  if (!value.selection || typeof value.selection !== 'object' || Array.isArray(value.selection)) refuse('CONFIG_SCHEMA', path + '/selection');
  const hasCustom = Object.hasOwn(value.selection, 'customProvider');
  record(value.selection, hasCustom ? ['provider', 'model', 'thinking', 'api', 'customProvider'] : ['provider', 'model', 'thinking', 'api'], path + '/selection');
  validatePiSelectionOrRefuse(value.selection, path + '/selection');
  const tools = list(value.tools, path + '/tools', 128).map(item => text(item, path + '/tools', 128));
  if (new Set(tools).size !== tools.length || tools.some(name => !['read', 'bash', 'write', 'edit', 'delete', 'codemode', 'mcp__workspace__read_file'].includes(name) && !isExternalMcpToolName(name))) refuse('CAPABILITY_UNSUPPORTED', path + '/tools');
  const checkedContext = context(value.context, path + '/context'); mcp(value.mcp, tools, path + '/mcp');
  return { ...(raw as unknown as RoleProfile), adapter: 'pi', context: checkedContext, ...(checkedLimits !== undefined ? { limits: checkedLimits } : {}) };
}
/** Outbound endpoints accept exact https URLs or explicit-port loopback http; credentials, query strings and fragments never pass. */
function endpointUrl(raw: unknown, path: string): string {
  const value = text(raw, path, 2048);
  let url: URL; try { url = new URL(value); } catch { refuse('CONFIG_SCHEMA', path); }
  if (url.href !== value || url.username || url.password || url.hash || url.search) refuse('CONFIG_SCHEMA', path);
  const loopback = url.protocol === 'http:' && (url.hostname === '127.0.0.1' || url.hostname === '[::1]') && url.port !== '';
  if (url.protocol !== 'https:' && !loopback) refuse('CONFIG_SCHEMA', path);
  return value;
}
function gateEndpoint(raw: unknown, path: string): GateEndpoint {
  const value = record(raw, ['id', 'url', 'signingCredentialRef', 'authCredentialRef', 'timeoutMs', 'maxPollMs', 'pollInitialMs', 'pollMaxMs', 'jitter'], path);
  id(value.id, path + '/id'); endpointUrl(value.url, path + '/url'); id(value.signingCredentialRef, path + '/signingCredentialRef');
  if (value.authCredentialRef !== null) id(value.authCredentialRef, path + '/authCredentialRef');
  integer(value.timeoutMs, 1000, 3600000, path + '/timeoutMs'); integer(value.maxPollMs, 1000, 3600000, path + '/maxPollMs');
  integer(value.pollInitialMs, 100, 30000, path + '/pollInitialMs'); integer(value.pollMaxMs, value.pollInitialMs as number, value.maxPollMs as number, path + '/pollMaxMs');
  integer(value.jitter, 0, 1000, path + '/jitter');
  return raw as GateEndpoint;
}
function publicationEndpoint(raw: unknown, path: string): PublicationEndpoint {
  const value = record(raw, ['id', 'url', 'signingCredentialRef', 'authCredentialRef', 'timeoutMs'], path);
  id(value.id, path + '/id'); endpointUrl(value.url, path + '/url'); id(value.signingCredentialRef, path + '/signingCredentialRef');
  if (value.authCredentialRef !== null) id(value.authCredentialRef, path + '/authCredentialRef');
  integer(value.timeoutMs, 1000, 300000, path + '/timeoutMs');
  return raw as PublicationEndpoint;
}
export function validateRegistry(raw: unknown): TrustedRegistry {
  const top = record(raw, ['apiVersion', 'kind', 'metadata', 'spec'], '/registry');
  if (top.apiVersion !== CONTROLLER_API_VERSION || top.kind !== 'TrustedRegistry') refuse('CONFIG_SCHEMA', '/registry');
  id(record(top.metadata, ['name'], '/registry/metadata').name, '/registry/metadata/name');
  const spec = top.spec as Record<string, unknown>, hasGate = Object.hasOwn(spec, 'gateEndpoints'), hasPublication = Object.hasOwn(spec, 'publicationEndpoints'), hasHost = Object.hasOwn(spec, 'host');
  const value = record(top.spec, ['version', 'resourceVersion', 'handlers', 'roleProfiles', 'resources', 'runtimeProfiles', 'credentialBindings', 'environmentBindings',
    ...(hasHost ? ['host' as const] : []), ...(hasGate ? ['gateEndpoints' as const] : []), ...(hasPublication ? ['publicationEndpoints' as const] : [])], '/registry/spec');
  integer(value.version, 1, 1, '/registry/spec/version'); text(value.resourceVersion, '/registry/spec/resourceVersion', 128);
  if (hasHost) {
    const host = record(value.host, ['localChecks'], '/registry/spec/host');
    const localChecks = record(host.localChecks, ['backend'], '/registry/spec/host/localChecks');
    if (localChecks.backend !== 'direct') refuse('CONFIG_SCHEMA', '/registry/spec/host/localChecks/backend');
  }
  const handlers = list(value.handlers).map((item, i) => validateHandler(item, '/registry/spec/handlers/' + i)); unique(handlers, '/registry/spec/handlers');
  const roles = list(value.roleProfiles).map((item, i) => role(item, '/registry/spec/roleProfiles/' + i)); unique(roles, '/registry/spec/roleProfiles');
  for (const item of list(value.runtimeProfiles)) {
    const runtime = record(item, ['id', 'identity', 'dockerExecutable', 'dockerSocket'], '/registry/spec/runtimeProfiles'); id(runtime.id);
    for (const name of ['dockerExecutable', 'dockerSocket']) if (!isAbsolute(text(runtime[name], '/registry/spec/runtimeProfiles', 4096)) || /[\0\r\n,]/.test(runtime[name] as string)) refuse('CONFIG_SCHEMA', '/registry/spec/runtimeProfiles');
    const identity = record(runtime.identity, ['sdkIntegrity', 'graphDigest', 'imageDigest', 'configDigest', 'profile'], '/registry/spec/runtimeProfiles');
    text(identity.sdkIntegrity); digestValue(identity.graphDigest); digestValue(identity.configDigest);
    if (identity.profile !== 'linux/arm64' || !/^sha256:[0-9a-f]{64}$/.test(text(identity.imageDigest))) refuse('CAPABILITY_UNSUPPORTED', '/registry/spec/runtimeProfiles');
  }
  unique(value.runtimeProfiles as readonly { id: string }[], '/registry/spec/runtimeProfiles');
  for (const item of list(value.resources)) {
    const resource = record(item, ['id', 'kind', 'path', 'digest'], '/registry/spec/resources'); id(resource.id); digestValue(resource.digest); enumValue(resource.kind, ['instruction', 'skill', 'document'], '/registry/spec/resources');
    if (!digestArtifact(text(resource.path, '/registry/spec/resources', 1024), new Uint8Array()).ok) refuse('CONFIG_SCHEMA', '/registry/spec/resources');
  }
  unique(value.resources as readonly { id: string }[], '/registry/spec/resources');
  const bindings = list(value.credentialBindings).map(item => {
    const binding = record(item, ['id', 'consumer', 'destinationRef', 'environmentNames', 'template'], '/registry/spec/credentialBindings');
    id(binding.id); id(binding.destinationRef); enumValue(binding.consumer, ['provider', 'mcp', 'gate', 'publisher', 'exec'], '/registry/spec/credentialBindings');
    const names = list(binding.environmentNames).map(name => text(name)); if (new Set(names).size !== names.length || names.some(name => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) refuse('CONFIG_SCHEMA', '/registry/spec/credentialBindings');
    const parts = template(text(binding.template), '/registry/spec/credentialBindings'), used = parts.flatMap(part => part.name === null ? [] : [part.name]);
    if (!used.length || used.some(name => !names.includes(name))) refuse('CONFIG_SCHEMA', '/registry/spec/credentialBindings');
    return binding;
  });
  unique(bindings as unknown as readonly { id: string }[], '/registry/spec/credentialBindings');
  roles.forEach((profile, index) => {
    if (profile.adapter !== 'exec' || profile.exec?.credentialRefs === undefined) return;
    const claimed = new Set<string>(Object.keys(profile.exec.env ?? {}));
    for (const ref of profile.exec.credentialRefs) {
      const binding = bindings.find(item => item.id === ref);
      if (!binding || binding.consumer !== 'exec') refuse('CONFIG_REFERENCE', `/registry/spec/roleProfiles/${index}/exec/credentialRefs`);
      for (const name of list(binding.environmentNames).map(item => text(item))) {
        if (name.length > 64 || EXEC_RESERVED_ENV_NAMES.includes(name) || name.startsWith('LOOPWRIGHT_') || claimed.has(name)) {
          refuse('CONFIG_SCHEMA', `/registry/spec/roleProfiles/${index}/exec/credentialRefs`);
        }
        claimed.add(name);
      }
    }
  });
  const environment = list(value.environmentBindings).map(item => {
    const binding = record(item, ['name', 'classification', 'paths'], '/registry/spec/environmentBindings');
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(text(binding.name))) refuse('CONFIG_SCHEMA', '/registry/spec/environmentBindings');
    enumValue(binding.classification, ['nonsecret', 'credential'], '/registry/spec/environmentBindings');
    const paths = list(binding.paths).map(path => text(path, '/registry/spec/environmentBindings', 1024));
    if (new Set(paths).size !== paths.length || paths.some(path => !path.startsWith('/spec/task/') && !/^\/spec\/credentials\/(?:0|[1-9][0-9]*)\/template$/.test(path) || /[\0\r\n]/.test(path))) refuse('CONFIG_SCHEMA', '/registry/spec/environmentBindings');
    return { name: binding.name, paths };
  });
  if (new Set(environment.map(item => item.name)).size !== environment.length) refuse('CONFIG_SCHEMA', '/registry/spec/environmentBindings');
  const gateEndpoints = (hasGate ? list(value.gateEndpoints, '/registry/spec/gateEndpoints', 16).map((item, i) => gateEndpoint(item, '/registry/spec/gateEndpoints/' + i)) : []);
  const publicationEndpoints = (hasPublication ? list(value.publicationEndpoints, '/registry/spec/publicationEndpoints', 16).map((item, i) => publicationEndpoint(item, '/registry/spec/publicationEndpoints/' + i)) : []);
  unique(gateEndpoints, '/registry/spec/gateEndpoints'); unique(publicationEndpoints, '/registry/spec/publicationEndpoints');
  const checked = raw as TrustedRegistry;
  return { ...checked, spec: { ...checked.spec, roleProfiles: roles, gateEndpoints, publicationEndpoints } };
}
