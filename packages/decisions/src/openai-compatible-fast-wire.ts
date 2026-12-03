import { DECISION_DEFAULT_MAX_ECE, DecisionError } from './types.js';
import type {
  DecisionCalibrationCheckResult,
  DecisionChoiceOutput,
  DecisionChoiceQuestion,
  DecisionNoulOutput,
  DecisionNoulQuestion,
  DecisionPolicyConfig,
  DecisionProviderUsage,
  DecisionQuestion,
  DecisionQuestionOutput,
  DecisionScoreOutput,
  DecisionScoreQuestion,
} from './types.js';

const PROBABILITY_SUM_TOLERANCE = 1e-3;
const ISO_TIMESTAMP_PATTERN = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2}))?$/;
const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_CALIBRATION_METADATA_CHARS = 256;

const SYSTEM_PROMPT = [
  'You are an advisory System-One decision evaluator.',
  'Evaluate each structured question solely against the provided JSON state.',
  'Return strictly valid JSON matching the provided response_format schema with calibrated probabilities in [0, 1] that sum to 1.0.',
].join(' ');

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function hasForbiddenProtoKey(value: unknown, depth = 0): boolean {
  if (depth > 32 || value === null || typeof value !== 'object') return false;
  if (Array.isArray(value)) {
    return value.some(entry => hasForbiddenProtoKey(entry, depth + 1));
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return true;
    const child = (value as Record<string, unknown>)[key];
    if (hasForbiddenProtoKey(child, depth + 1)) return true;
  }
  return false;
}

function failResponse(detail: string): never {
  throw new DecisionError('DECISION_RESPONSE_INVALID', detail);
}

function assertFiniteUnit(value: unknown, detail: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    failResponse(detail);
  }
  return value;
}

function assertSumToOne(values: readonly number[], detail: string): void {
  const sum = values.reduce((total, value) => total + value, 0);
  if (Math.abs(sum - 1) > PROBABILITY_SUM_TOLERANCE) {
    failResponse(`${detail} sum to ${sum} instead of 1.0 ± ${PROBABILITY_SUM_TOLERANCE}`);
  }
}

function assertExactKeys(raw: Record<string, unknown>, expectedKeys: readonly string[], detail: string): void {
  const actualKeys = Object.keys(raw);
  if (actualKeys.length !== expectedKeys.length) {
    failResponse(`${detail} must contain exact keys [${expectedKeys.join(', ')}]`);
  }
  const expectedSet = new Set(expectedKeys);
  for (const key of actualKeys) {
    if (!expectedSet.has(key)) {
      failResponse(`${detail} contains unexpected key "${key}"`);
    }
  }
}

export function isValidMaxEce(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1;
}

/**
 * Validate an explicit `http(s)` endpoint URL for `openai-compatible-fast`, rejecting embedded
 * credentials and query parameters that could smuggle API keys into request URLs.
 */
export function validateOpenAiFastDirectEndpoint(endpoint: string): string {
  if (typeof endpoint !== 'string' || endpoint.trim().length === 0) {
    throw new DecisionError('DECISION_POLICY_INVALID', 'endpoint must be an http(s) URL string');
  }
  let parsed: URL;
  try {
    parsed = new URL(endpoint.trim());
  } catch {
    throw new DecisionError('DECISION_POLICY_INVALID', 'endpoint must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DecisionError('DECISION_POLICY_INVALID', 'endpoint must use http or https protocol');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new DecisionError('DECISION_POLICY_INVALID', 'endpoint must not embed credentials');
  }
  if (parsed.search.length > 0) {
    throw new DecisionError('DECISION_POLICY_INVALID', 'endpoint must not carry query parameters; pass credentials via apiKey or apiKeyEnv');
  }
  if (parsed.hash.length > 0) {
    throw new DecisionError('DECISION_POLICY_INVALID', 'endpoint must not carry a URL fragment');
  }
  return parsed.toString();
}

/**
 * Resolve an OpenAI-compatible `baseUrl` or full chat completions endpoint to a canonical
 * `http(s)://.../chat/completions` URL.
 */
export function resolveOpenAiChatCompletionsEndpoint(baseUrl: string): string {
  if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) {
    throw new DecisionError('DECISION_POLICY_INVALID', 'baseUrl must be a non-empty http(s) URL string');
  }
  let parsed: URL;
  try {
    parsed = new URL(baseUrl.trim());
  } catch {
    throw new DecisionError('DECISION_POLICY_INVALID', 'baseUrl must be a valid http(s) URL');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new DecisionError('DECISION_POLICY_INVALID', 'baseUrl must use http or https protocol');
  }
  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new DecisionError('DECISION_POLICY_INVALID', 'baseUrl must not embed credentials');
  }
  if (parsed.search.length > 0) {
    throw new DecisionError('DECISION_POLICY_INVALID', 'baseUrl must not carry query parameters; pass credentials via apiKey or apiKeyEnv');
  }
  if (parsed.hash.length > 0) {
    throw new DecisionError('DECISION_POLICY_INVALID', 'baseUrl must not carry a URL fragment');
  }
  const trimmedPath = parsed.pathname.replace(/\/+$/, '');
  if (trimmedPath.length === 0) {
    parsed.pathname = '/v1/chat/completions';
  } else if (trimmedPath.endsWith('/chat/completions')) {
    parsed.pathname = trimmedPath;
  } else {
    parsed.pathname = `${trimmedPath}/chat/completions`;
  }
  return parsed.toString();
}

export interface EvaluateCalibrationEvidenceOptions {
  readonly maxEce?: number;
  readonly minSampleCount?: number;
  readonly expectedModel?: string;
  readonly maxCalibrationAgeMs?: number;
  readonly now?: () => number;
}

/**
 * Mandatory offline ECE calibration gate for model-backed advisory providers: validates untrusted
 * `calibrationEvidence` records (including null-prototype objects) against `maxEce`, positive
 * `sampleCount`, ISO-8601 `evaluatedAt`, and optional model binding without throwing.
 */
export function evaluateCalibrationEvidence(
  evidence: unknown,
  options: EvaluateCalibrationEvidenceOptions = {},
): DecisionCalibrationCheckResult {
  const rawMaxEce = options.maxEce ?? DECISION_DEFAULT_MAX_ECE;
  const maxEce = isValidMaxEce(rawMaxEce) ? rawMaxEce : DECISION_DEFAULT_MAX_ECE;
  if (!isValidMaxEce(rawMaxEce)) {
    return Object.freeze({
      calibrated: false,
      status: 'malformed_evidence',
      reason: 'maxEce must be a finite number in [0, 1]',
      ece: null,
      maxEce,
      sampleCount: null,
    });
  }
  const rawMinSamples = options.minSampleCount ?? 1;
  if (typeof rawMinSamples !== 'number' || !Number.isSafeInteger(rawMinSamples) || rawMinSamples < 1) {
    return Object.freeze({
      calibrated: false,
      status: 'malformed_evidence',
      reason: 'minSampleCount must be a positive integer',
      ece: null,
      maxEce,
      sampleCount: null,
    });
  }
  if (options.maxCalibrationAgeMs !== undefined) {
    if (
      typeof options.maxCalibrationAgeMs !== 'number'
      || !Number.isSafeInteger(options.maxCalibrationAgeMs)
      || options.maxCalibrationAgeMs < 1
    ) {
      return Object.freeze({
        calibrated: false,
        status: 'malformed_evidence',
        reason: 'maxCalibrationAgeMs must be a positive integer',
        ece: null,
        maxEce,
        sampleCount: null,
      });
    }
  }
  if (evidence === undefined || evidence === null) {
    return Object.freeze({
      calibrated: false,
      status: 'missing_evidence',
      reason: 'offline ECE calibrationEvidence is required for openai-compatible-fast',
      ece: null,
      maxEce,
      sampleCount: null,
    });
  }
  if (!isPlainRecord(evidence) || hasForbiddenProtoKey(evidence)) {
    return Object.freeze({
      calibrated: false,
      status: 'malformed_evidence',
      reason: 'calibrationEvidence must be a plain object without forbidden prototype keys',
      ece: null,
      maxEce,
      sampleCount: null,
    });
  }
  const ece = evidence['ece'];
  if (typeof ece !== 'number' || !Number.isFinite(ece) || ece < 0 || ece > 1) {
    return Object.freeze({
      calibrated: false,
      status: 'malformed_evidence',
      reason: 'calibrationEvidence.ece must be a finite number in [0, 1]',
      ece: null,
      maxEce,
      sampleCount: null,
    });
  }
  const sampleCount = evidence['sampleCount'];
  if (typeof sampleCount !== 'number' || !Number.isSafeInteger(sampleCount) || sampleCount < 1) {
    return Object.freeze({
      calibrated: false,
      status: 'malformed_evidence',
      reason: 'calibrationEvidence.sampleCount must be a positive integer',
      ece,
      maxEce,
      sampleCount: null,
    });
  }
  const evaluatedAt = evidence['evaluatedAt'];
  if (
    typeof evaluatedAt !== 'string'
    || evaluatedAt.length === 0
    || evaluatedAt.length > 64
    || !ISO_TIMESTAMP_PATTERN.test(evaluatedAt)
    || Number.isNaN(Date.parse(evaluatedAt))
  ) {
    return Object.freeze({
      calibrated: false,
      status: 'malformed_evidence',
      reason: 'calibrationEvidence.evaluatedAt must be a valid ISO-8601 timestamp string',
      ece,
      maxEce,
      sampleCount,
    });
  }
  const evaluatedAtMs = Date.parse(evaluatedAt);
  if (options.maxCalibrationAgeMs !== undefined) {
    const nowMs = (options.now ?? Date.now)();
    if (!Number.isFinite(nowMs) || evaluatedAtMs > nowMs || nowMs - evaluatedAtMs > options.maxCalibrationAgeMs) {
      const detail = Number.isFinite(nowMs) && evaluatedAtMs > nowMs
        ? `calibrationEvidence.evaluatedAt (${evaluatedAt}) is in the future relative to current clock`
        : `calibrationEvidence.evaluatedAt (${evaluatedAt}) exceeds maxCalibrationAgeMs (${options.maxCalibrationAgeMs})`;
      return Object.freeze({
        calibrated: false,
        status: 'stale_evidence',
        reason: detail,
        ece,
        maxEce,
        sampleCount,
      });
    }
  }
  for (const optionalKey of ['corpusId', 'reportDigest', 'model'] as const) {
    const val = evidence[optionalKey];
    if (val !== undefined && (typeof val !== 'string' || val.trim().length === 0 || val.length > MAX_CALIBRATION_METADATA_CHARS)) {
      return Object.freeze({
        calibrated: false,
        status: 'malformed_evidence',
        reason: `calibrationEvidence.${optionalKey} must be a non-empty string of at most ${MAX_CALIBRATION_METADATA_CHARS} characters`,
        ece,
        maxEce,
        sampleCount,
      });
    }
  }
  if (sampleCount < rawMinSamples) {
    return Object.freeze({
      calibrated: false,
      status: 'insufficient_samples',
      reason: `calibrationEvidence.sampleCount (${sampleCount}) is below the required minimum (${rawMinSamples})`,
      ece,
      maxEce,
      sampleCount,
    });
  }
  const evidenceModel = evidence['model'] as string | undefined;
  if (evidenceModel !== undefined && options.expectedModel !== undefined && evidenceModel !== options.expectedModel) {
    return Object.freeze({
      calibrated: false,
      status: 'model_mismatch',
      reason: `calibrationEvidence.model ("${evidenceModel}") does not match configured model ("${options.expectedModel}")`,
      ece,
      maxEce,
      sampleCount,
    });
  }
  if (ece > maxEce) {
    return Object.freeze({
      calibrated: false,
      status: 'ece_exceeded',
      reason: `calibrationEvidence.ece (${ece}) exceeds maxEce (${maxEce})`,
      ece,
      maxEce,
      sampleCount,
    });
  }
  return Object.freeze({
    calibrated: true,
    status: 'calibrated',
    reason: null,
    ece,
    maxEce,
    sampleCount,
  });
}

/** Evaluate offline ECE calibration gating for a normalized `DecisionPolicyConfig`. */
export function evaluatePolicyCalibrationGate(
  policy: DecisionPolicyConfig,
  now?: () => number,
): DecisionCalibrationCheckResult {
  const opts = policy.openAiCompatibleFastOptions ?? null;
  const hasOptsCalibration = opts !== null && (
    Object.prototype.hasOwnProperty.call(opts, 'calibrationEvidence')
    || Object.prototype.hasOwnProperty.call(opts, 'calibrationEvidenceMalformedReason')
  );
  const malformedReason = hasOptsCalibration
    ? opts.calibrationEvidenceMalformedReason ?? null
    : policy.calibrationEvidenceMalformedReason ?? null;
  const maxEce = opts?.maxEce ?? policy.maxEce ?? DECISION_DEFAULT_MAX_ECE;
  const minSampleCount = opts?.minSampleCount ?? 1;
  const maxCalibrationAgeMs = opts?.maxCalibrationAgeMs ?? policy.maxCalibrationAgeMs;
  if (malformedReason !== null) {
    const normalizedMaxEce = isValidMaxEce(maxEce) ? maxEce : DECISION_DEFAULT_MAX_ECE;
    return Object.freeze({
      calibrated: false,
      status: 'malformed_evidence',
      reason: malformedReason,
      ece: null,
      maxEce: normalizedMaxEce,
      sampleCount: null,
    });
  }
  const evidence = hasOptsCalibration
    ? opts.calibrationEvidence
    : policy.calibrationEvidence;
  return evaluateCalibrationEvidence(evidence, {
    maxEce,
    minSampleCount,
    expectedModel: policy.model,
    ...(maxCalibrationAgeMs !== undefined ? { maxCalibrationAgeMs } : {}),
    ...(now !== undefined ? { now } : {}),
  });
}

/**
 * Build a strict OpenAI Structured Outputs JSON schema covering a validated batch of `choice`,
 * `score`, and `noul` questions (`additionalProperties: false` and explicit `required` at every
 * object level).
 */
export function buildOpenAiCompatibleFastResponseSchema(questions: readonly DecisionQuestion[]): Readonly<Record<string, unknown>> {
  const answerProperties: Record<string, unknown> = {};
  const requiredQuestionIds: string[] = [];
  for (const question of questions) {
    if (question.type === 'box') {
      throw new DecisionError('DECISION_PRIMITIVE_UNSUPPORTED', 'box primitive is not supported on the openai-compatible-fast provider');
    }
    requiredQuestionIds.push(question.id);
    if (question.type === 'choice') {
      const optionKeys = Object.keys(question.options);
      const probabilityProperties: Record<string, unknown> = {};
      for (const key of optionKeys) {
        probabilityProperties[key] = { type: 'number', minimum: 0, maximum: 1 };
      }
      answerProperties[question.id] = {
        type: 'object',
        additionalProperties: false,
        required: ['choice', 'confidence', 'probabilities'],
        properties: {
          choice: question.allowNone === true
            ? { type: ['string', 'null'], enum: [...optionKeys, null] }
            : { type: 'string', enum: [...optionKeys] },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          probabilities: {
            type: 'object',
            additionalProperties: false,
            required: [...optionKeys],
            properties: probabilityProperties,
          },
        },
      };
    } else if (question.type === 'score') {
      answerProperties[question.id] = {
        type: 'object',
        additionalProperties: false,
        required: ['score', 'confidence', 'probabilities'],
        properties: {
          score: { type: 'number', minimum: 0, maximum: question.criteria.length - 1 },
          confidence: { type: 'number', minimum: 0, maximum: 1 },
          probabilities: {
            type: 'array',
            minItems: question.criteria.length,
            maxItems: question.criteria.length,
            items: { type: 'number', minimum: 0, maximum: 1 },
          },
        },
      };
    } else {
      answerProperties[question.id] = {
        type: 'object',
        additionalProperties: false,
        required: ['noul'],
        properties: {
          noul: { type: 'number', minimum: 0, maximum: 1 },
        },
      };
    }
  }
  return {
    type: 'object',
    additionalProperties: false,
    required: ['answers'],
    properties: {
      answers: {
        type: 'object',
        additionalProperties: false,
        required: requiredQuestionIds,
        properties: answerProperties,
      },
    },
  };
}

function serializePromptQuestion(question: DecisionQuestion): Record<string, unknown> {
  if (question.type === 'choice') {
    return {
      id: question.id,
      type: 'choice',
      prompt: question.prompt,
      options: { ...question.options },
      ...(question.allowNone === true ? { allowNone: true } : {}),
    };
  }
  if (question.type === 'score') {
    return {
      id: question.id,
      type: 'score',
      prompt: question.prompt,
      criteria: [...question.criteria],
      scale: { min: 0, max: question.criteria.length - 1 },
    };
  }
  if (question.type === 'noul') {
    return {
      id: question.id,
      type: 'noul',
      prompt: question.prompt,
      ...(question.threshold !== undefined ? { threshold: question.threshold } : {}),
    };
  }
  throw new DecisionError('DECISION_PRIMITIVE_UNSUPPORTED', 'box primitive is not supported on the openai-compatible-fast provider');
}

/**
 * Format an OpenAI-compatible `/v1/chat/completions` JSON request body forcing `temperature: 0`
 * and strict `response_format` JSON schema for `choice`, `score`, and `noul` primitives.
 */
export function formatOpenAiCompatibleFastRequest(
  questions: readonly DecisionQuestion[],
  stateBody: string,
  policy: DecisionPolicyConfig,
): string {
  let state: unknown;
  try {
    state = JSON.parse(stateBody);
  } catch {
    throw new DecisionError('DECISION_SCHEMA_INVALID', 'sanitized state body is not valid JSON');
  }
  const schema = buildOpenAiCompatibleFastResponseSchema(questions);
  const wireQuestions = questions.map(serializePromptQuestion);
  return JSON.stringify({
    model: policy.model,
    temperature: 0,
    messages: [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: JSON.stringify({ state, questions: wireQuestions }) },
    ],
    response_format: {
      type: 'json_schema',
      json_schema: {
        name: 'loopwright_advisory_decision_batch',
        strict: true,
        schema,
      },
    },
  });
}

function parseChatUsage(raw: unknown): DecisionProviderUsage | null {
  if (raw === undefined || raw === null) return null;
  if (!isPlainRecord(raw)) failResponse('usage must be a plain object when present');
  const rawInput = raw['prompt_tokens'] ?? raw['input_tokens'];
  const rawOutput = raw['completion_tokens'] ?? raw['output_tokens'];
  if (typeof rawInput !== 'number' || !Number.isFinite(rawInput) || rawInput < 0) {
    failResponse('usage.prompt_tokens must be a non-negative finite number');
  }
  if (typeof rawOutput !== 'number' || !Number.isFinite(rawOutput) || rawOutput < 0) {
    failResponse('usage.completion_tokens must be a non-negative finite number');
  }
  return { input_tokens: rawInput, output_tokens: rawOutput };
}

function parseStrictChoice(question: DecisionChoiceQuestion, raw: Record<string, unknown>): DecisionChoiceOutput {
  assertExactKeys(raw, ['choice', 'confidence', 'probabilities'], `choice answer ${question.id}`);
  const declaredKeys = Object.keys(question.options);
  const rawProbabilities = raw['probabilities'];
  if (!isPlainRecord(rawProbabilities)) {
    failResponse(`choice answer ${question.id} probabilities must be a keyed object`);
  }
  assertExactKeys(rawProbabilities, declaredKeys, `choice answer ${question.id} probabilities`);
  const values = declaredKeys.map(key => assertFiniteUnit(rawProbabilities[key], `choice answer ${question.id} probability for option ${key}`));
  assertSumToOne(values, `choice answer ${question.id} probabilities`);
  const probabilities: Record<string, number> = {};
  for (const [index, key] of declaredKeys.entries()) {
    probabilities[key] = values[index] as number;
  }
  const confidence = assertFiniteUnit(raw['confidence'], `choice answer ${question.id} confidence`);
  const rawChoice = raw['choice'];
  if (rawChoice === null) {
    if (question.allowNone !== true) {
      failResponse(`choice answer ${question.id} must not be null when allowNone is false`);
    }
    return { type: 'choice', id: question.id, choice: null, confidence, probabilities };
  }
  if (typeof rawChoice !== 'string' || !declaredKeys.includes(rawChoice)) {
    failResponse(`choice answer ${question.id} must select a declared option key`);
  }
  return { type: 'choice', id: question.id, choice: rawChoice, confidence, probabilities };
}

function parseStrictScore(question: DecisionScoreQuestion, raw: Record<string, unknown>): DecisionScoreOutput {
  assertExactKeys(raw, ['score', 'confidence', 'probabilities'], `score answer ${question.id}`);
  const criteriaCount = question.criteria.length;
  const rawProbabilities = raw['probabilities'];
  if (!Array.isArray(rawProbabilities) || rawProbabilities.length !== criteriaCount) {
    failResponse(`score answer ${question.id} probabilities array must have ${criteriaCount} entries`);
  }
  const probabilities = rawProbabilities.map((value, index) => assertFiniteUnit(value, `score answer ${question.id} probability ${index}`));
  assertSumToOne(probabilities, `score answer ${question.id} probabilities`);
  const rawScore = raw['score'];
  if (typeof rawScore !== 'number' || !Number.isFinite(rawScore)) {
    failResponse(`score answer ${question.id} score must be a finite number`);
  }
  if (rawScore < 0 || rawScore > criteriaCount - 1) {
    failResponse(`score answer ${question.id} score ${rawScore} is outside the declared [0, ${criteriaCount - 1}] scale`);
  }
  const confidence = assertFiniteUnit(raw['confidence'], `score answer ${question.id} confidence`);
  if (criteriaCount < 2) {
    failResponse(`score answer ${question.id} requires at least two criteria levels`);
  }
  const normalizedScore = rawScore / (criteriaCount - 1);
  return { type: 'score', id: question.id, score: rawScore, normalizedScore, confidence, probabilities };
}

function parseStrictNoul(question: DecisionNoulQuestion, raw: Record<string, unknown>, policy: DecisionPolicyConfig): DecisionNoulOutput {
  assertExactKeys(raw, ['noul'], `noul answer ${question.id}`);
  const noul = assertFiniteUnit(raw['noul'], `noul answer ${question.id} probability`);
  const threshold = question.threshold ?? policy.minConfidence;
  const confidence = Math.abs(2 * noul - 1);
  return { type: 'noul', id: question.id, noul, confidence, threshold, affirmative: noul >= threshold };
}

/**
 * Parse and strictly validate an OpenAI-compatible `/v1/chat/completions` JSON response for
 * `openai-compatible-fast`. Fails closed with `DECISION_RESPONSE_INVALID` on refusals, missing
 * choices, invalid JSON, prototype pollution, or any schema mismatch.
 */
export function parseOpenAiCompatibleFastResponse(
  questions: readonly DecisionQuestion[],
  rawResponse: unknown,
  policy: DecisionPolicyConfig,
): { readonly outputs: readonly DecisionQuestionOutput[]; readonly usage: DecisionProviderUsage | null } {
  if (!isPlainRecord(rawResponse)) {
    failResponse('openai-compatible-fast response must be a plain object');
  }
  const rawChoices = rawResponse['choices'];
  if (!Array.isArray(rawChoices) || rawChoices.length === 0) {
    failResponse('openai-compatible-fast response must carry a non-empty choices array');
  }
  const firstChoice = rawChoices[0];
  if (!isPlainRecord(firstChoice)) {
    failResponse('openai-compatible-fast choices[0] must be a plain object');
  }
  const message = firstChoice['message'];
  if (!isPlainRecord(message)) {
    failResponse('openai-compatible-fast choices[0].message must be a plain object');
  }
  const refusal = message['refusal'];
  if (typeof refusal === 'string' && refusal.trim().length > 0) {
    failResponse(`openai-compatible-fast model refused decision request: ${refusal.slice(0, 128)}`);
  }
  const content = message['content'];
  if (typeof content !== 'string' || content.trim().length === 0) {
    failResponse('openai-compatible-fast choices[0].message.content must be a non-empty JSON string');
  }
  let parsedContent: unknown;
  try {
    parsedContent = JSON.parse(content);
  } catch {
    failResponse('openai-compatible-fast message.content is not valid JSON');
  }
  if (!isPlainRecord(parsedContent) || hasForbiddenProtoKey(parsedContent)) {
    failResponse('openai-compatible-fast message.content must decode to a plain JSON object');
  }
  assertExactKeys(parsedContent, ['answers'], 'openai-compatible-fast response payload');
  const rawAnswers = parsedContent['answers'];
  if (!isPlainRecord(rawAnswers)) {
    failResponse('openai-compatible-fast answers must be a keyed object');
  }
  assertExactKeys(rawAnswers, questions.map(question => question.id), 'openai-compatible-fast answers');
  const outputs = questions.map((question): DecisionQuestionOutput => {
    const rawAnswer = rawAnswers[question.id];
    if (!isPlainRecord(rawAnswer)) {
      failResponse(`missing or non-object answer for ${question.id}`);
    }
    if (question.type === 'choice') return parseStrictChoice(question, rawAnswer);
    if (question.type === 'score') return parseStrictScore(question, rawAnswer);
    if (question.type === 'noul') return parseStrictNoul(question, rawAnswer, policy);
    throw new DecisionError('DECISION_PRIMITIVE_UNSUPPORTED', 'box primitive is not supported on the openai-compatible-fast provider');
  });
  const usage = parseChatUsage(rawResponse['usage']);
  return { outputs, usage };
}
