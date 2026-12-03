import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import {
  DECISION_DEFAULT_MAX_ECE,
  DECISION_FORBIDDEN_AUTHORITY_INTENTS,
  DECISION_PROVIDER_API_KEY_ENV,
  DECISION_PROVIDER_DEFAULTS,
  DecisionBudgetTracker,
  DecisionClient,
  DecisionError,
  HttpDecisionTransport,
  assertDecisionAuthorityBoundary,
  buildOpenAiCompatibleFastResponseSchema,
  createOpenAiCompatibleFastAdapter,
  evaluateCalibrationEvidence,
  evaluateDecision,
  evaluateSpeculativeFanOut,
  getProviderDialect,
  parseDecisionPolicyDocument,
  parseOpenAiCompatibleFastResponse,
  resolveOpenAiChatCompletionsEndpoint,
  routeEvolutionStrategy,
  routeTaskCapability,
  runControlledDecisionBenchmark,
  sanitizeDecisionState,
  validateDecisionPolicy,
  validateDecisionQuestions,
} from '../src/index.js';
import type {
  DecisionCalibrationEvidence,
  DecisionFanOutBranch,
  DecisionFetch,
  DecisionQuestion,
} from '../src/index.js';

const VALID_CALIBRATION: DecisionCalibrationEvidence = Object.freeze({
  ece: 0.042,
  sampleCount: 250,
  evaluatedAt: '2026-12-01T12:00:00Z',
  corpusId: 'offline-advisory-v1',
  model: 'fast-advisory-model',
});

const MIXED_QUESTIONS: readonly DecisionQuestion[] = validateDecisionQuestions([
  {
    type: 'choice',
    id: 'tier',
    prompt: 'Select capability tier',
    options: { fast: 'Fast tier', balanced: 'Balanced tier', strongest: 'Strongest tier' },
  },
  {
    type: 'score',
    id: 'risk',
    prompt: 'Score regression risk',
    criteria: ['low', 'medium', 'high'],
  },
  {
    type: 'noul',
    id: 'escalate',
    prompt: 'Should this candidate escalate?',
    threshold: 0.75,
  },
]);

const ENV_CLEANUP_KEYS = ['OPENAI_COMPATIBLE_FAST_API_KEY', 'OPENAI_API_KEY', 'CUSTOM_DECISION_TOKEN'];
const savedEnv = new Map<string, string | undefined>();

afterEach(() => {
  for (const key of ENV_CLEANUP_KEYS) {
    const prev = savedEnv.get(key);
    if (prev === undefined) delete process.env[key];
    else process.env[key] = prev;
    savedEnv.delete(key);
  }
});

function setTestEnv(key: string, value: string | undefined): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

interface CapturedRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

function makeChatCompletionResponse(
  answers: Record<string, unknown>,
  usage: Record<string, unknown> = { prompt_tokens: 110, completion_tokens: 28, total_tokens: 138 },
): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-test-1',
      object: 'chat.completion',
      model: 'fast-advisory-model',
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: JSON.stringify({ answers }) },
          finish_reason: 'stop',
        },
      ],
      usage,
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

function createMockFetch(
  handler: (request: CapturedRequest, signal: AbortSignal | null | undefined) => Promise<Response> | Response,
): { readonly fetch: DecisionFetch; readonly calls: CapturedRequest[] } {
  const calls: CapturedRequest[] = [];
  const fetchFn: DecisionFetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const rawHeaders = init?.headers ?? {};
    const headers: Record<string, string> = {};
    if (rawHeaders instanceof Headers) {
      rawHeaders.forEach((value, key) => { headers[key.toLowerCase()] = value; });
    } else if (Array.isArray(rawHeaders)) {
      for (const [key, value] of rawHeaders) headers[key.toLowerCase()] = value;
    } else {
      for (const [key, value] of Object.entries(rawHeaders)) {
        if (typeof value === 'string') headers[key.toLowerCase()] = value;
      }
    }
    const rawBody = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : {};
    const captured: CapturedRequest = {
      url,
      method: init?.method ?? 'GET',
      headers,
      body: rawBody,
    };
    calls.push(captured);
    return handler(captured, init?.signal);
  };
  return { fetch: fetchFn, calls };
}

describe('openai-compatible-fast provider contract and schema', () => {
  it('registers provider defaults, dialect, env lookup, and secret redaction', () => {
    assert.equal(getProviderDialect('openai-compatible-fast'), 'openai-chat-completions');
    assert.equal(DECISION_PROVIDER_DEFAULTS['openai-compatible-fast'].endpoint, 'https://api.openai.com/v1/chat/completions');
    assert.deepEqual(DECISION_PROVIDER_API_KEY_ENV['openai-compatible-fast'], ['OPENAI_COMPATIBLE_FAST_API_KEY', 'OPENAI_API_KEY']);
    assert.equal(DECISION_DEFAULT_MAX_ECE, 0.08);

    const policy = validateDecisionPolicy({ enabled: true, disclosurePolicy: 'repo-approved-redacted-evidence', provider: 'openai-compatible-fast' });
    assert.throws(
      () => sanitizeDecisionState({ note: 'leaked OPENAI_COMPATIBLE_FAST_API_KEY=abc' }, policy),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_DISCLOSURE_VIOLATION',
    );
  });

  it('normalizes baseUrl values to chat completions endpoints and rejects unsafe URLs', () => {
    assert.equal(resolveOpenAiChatCompletionsEndpoint('https://gateway.example.com'), 'https://gateway.example.com/v1/chat/completions');
    assert.equal(resolveOpenAiChatCompletionsEndpoint('https://gateway.example.com/v1'), 'https://gateway.example.com/v1/chat/completions');
    assert.equal(resolveOpenAiChatCompletionsEndpoint('https://gateway.example.com/v1/'), 'https://gateway.example.com/v1/chat/completions');
    assert.equal(resolveOpenAiChatCompletionsEndpoint('http://127.0.0.1:8080/v1/chat/completions'), 'http://127.0.0.1:8080/v1/chat/completions');
    assert.equal(resolveOpenAiChatCompletionsEndpoint('https://gateway.example.com/proxy/v1'), 'https://gateway.example.com/proxy/v1/chat/completions');
    assert.throws(
      () => resolveOpenAiChatCompletionsEndpoint('ftp://gateway.example.com/v1'),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_POLICY_INVALID',
    );
    assert.throws(
      () => resolveOpenAiChatCompletionsEndpoint('https://user:pass@gateway.example.com/v1'),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_POLICY_INVALID',
    );
  });

  it('parses YAML and JSON DecisionPolicy documents with openai-compatible-fast options and calibration evidence', () => {
    const yamlDoc = `apiVersion: loopwright.dev/v1alpha1
kind: DecisionPolicy
spec:
  enabled: true
  provider: openai-compatible-fast
  disclosurePolicy: repo-approved-redacted-evidence
  model: fast-advisory-model
  hardDeadlineMs: 2500
  openAiCompatibleFastOptions:
    baseUrl: http://127.0.0.1:9000/v1
    apiKeyEnv: CUSTOM_DECISION_TOKEN
    maxEce: 0.06
    minSampleCount: 100
    calibrationEvidence:
      ece: 0.04
      sampleCount: 200
      evaluatedAt: "2026-12-01T12:00:00Z"
      model: fast-advisory-model
`;
    const parsed = parseDecisionPolicyDocument(Buffer.from(yamlDoc, 'utf8'), 'yaml');
    assert.equal(parsed.provider, 'openai-compatible-fast');
    assert.equal(parsed.endpoint, 'http://127.0.0.1:9000/v1/chat/completions');
    assert.equal(parsed.onFallbackUnavailable, 'deterministic_default');
    assert.equal(parsed.openAiCompatibleFastOptions?.apiKeyEnv, 'CUSTOM_DECISION_TOKEN');
    assert.equal(parsed.openAiCompatibleFastOptions?.maxEce, 0.06);
    assert.equal(parsed.openAiCompatibleFastOptions?.calibrationEvidence?.ece, 0.04);

    assert.throws(
      () => validateDecisionQuestions([{ type: 'box', id: 'region', prompt: 'Where?' }], { ...parsed, allowImages: true }),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_PRIMITIVE_UNSUPPORTED',
    );
  });

  it('builds strict JSON schemas with additionalProperties: false and exact bounds for choice, score, and noul', () => {
    const schema = buildOpenAiCompatibleFastResponseSchema(MIXED_QUESTIONS) as Record<string, unknown>;
    assert.equal(schema['additionalProperties'], false);
    assert.deepEqual(schema['required'], ['answers']);
    const answersSchema = (schema['properties'] as Record<string, Record<string, unknown>>)['answers'];
    assert.ok(answersSchema !== undefined);
    assert.equal(answersSchema['additionalProperties'], false);
    assert.deepEqual(answersSchema['required'], ['tier', 'risk', 'escalate']);

    const props = answersSchema['properties'] as Record<string, Record<string, unknown>>;
    const tierProps = props['tier']?.['properties'] as Record<string, Record<string, unknown>>;
    assert.deepEqual(tierProps['choice'], { type: 'string', enum: ['fast', 'balanced', 'strongest'] });
    const riskProps = props['risk']?.['properties'] as Record<string, Record<string, unknown>>;
    assert.deepEqual(riskProps['score'], { type: 'number', minimum: 0, maximum: 2 });
    assert.equal(riskProps['probabilities']?.['minItems'], 3);
    assert.equal(riskProps['probabilities']?.['maxItems'], 3);
    const noulProps = props['escalate']?.['properties'] as Record<string, Record<string, unknown>>;
    assert.deepEqual(noulProps['noul'], { type: 'number', minimum: 0, maximum: 1 });
  });
});

describe('openai-compatible-fast calibrated happy paths', () => {
  it('evaluates choice, score, and noul with forced temperature: 0 and strict structured JSON schema', async () => {
    setTestEnv('CUSTOM_DECISION_TOKEN', 'bearer-token-from-env');
    const mock = createMockFetch(() => makeChatCompletionResponse({
      tier: { choice: 'balanced', confidence: 0.92, probabilities: { fast: 0.05, balanced: 0.92, strongest: 0.03 } },
      risk: { score: 1.5, confidence: 0.85, probabilities: [0.1, 0.4, 0.5] },
      escalate: { noul: 0.95 },
    }));

    const adapter = createOpenAiCompatibleFastAdapter({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fast-advisory-model',
      apiKeyEnv: 'CUSTOM_DECISION_TOKEN',
      timeoutMs: 2000,
      maxEce: 0.08,
      calibrationEvidence: VALID_CALIBRATION,
      fetch: mock.fetch,
    });

    assert.equal(adapter.calibration.calibrated, true);
    assert.equal(adapter.calibration.status, 'calibrated');

    const result = await adapter.evaluate({
      intent: 'route_capability_tier',
      state: { taskId: 'task.alpha', files: 4 },
      questions: MIXED_QUESTIONS,
      fallback: () => 'deterministic-fallback',
    });

    assert.equal(mock.calls.length, 1);
    const req = mock.calls[0];
    assert.ok(req !== undefined);
    assert.equal(req.method, 'POST');
    assert.equal(req.url, 'http://127.0.0.1:8080/v1/chat/completions');
    assert.equal(req.headers['authorization'], 'Bearer bearer-token-from-env');
    assert.equal(req.headers['content-type'], 'application/json');
    assert.equal(req.body['model'], 'fast-advisory-model');
    assert.equal(req.body['temperature'], 0);
    const responseFormat = req.body['response_format'] as Record<string, unknown>;
    assert.equal(responseFormat['type'], 'json_schema');
    const jsonSchema = responseFormat['json_schema'] as Record<string, unknown>;
    assert.equal(jsonSchema['strict'], true);
    assert.equal(jsonSchema['name'], 'loopwright_advisory_decision_batch');

    assert.equal(result.provider, 'openai-compatible-fast');
    assert.equal(result.effectiveProvider, 'openai-compatible-fast');
    assert.equal(result.mode, 'jev');
    assert.equal(result.source, 'jev');
    assert.equal(result.confidence, 'high');
    assert.equal(result.aggregateZone, 'high');
    assert.equal(result.fallbackReason, null);
    assert.equal(result.fallbackDetail, null);
    assert.equal(result.transportCalls, 1);
    assert.deepEqual(result.usage, { inputTokens: 110, outputTokens: 28 });

    const [choiceOutcome, scoreOutcome, noulOutcome] = result.outcomes;
    assert.ok(choiceOutcome?.output.type === 'choice' && choiceOutcome.output.choice === 'balanced');
    assert.ok(scoreOutcome?.output.type === 'score' && scoreOutcome.output.score === 1.5 && scoreOutcome.output.normalizedScore === 0.75);
    assert.ok(noulOutcome?.output.type === 'noul' && noulOutcome.output.noul === 0.95 && noulOutcome.output.affirmative === true);
    assert.ok(Math.abs(noulOutcome.output.confidence - 0.9) < 1e-9);
  });

  it('handles single-primitive choice, score, and noul calls plus null-prototype calibrationEvidence', async () => {
    const nullProtoCal = Object.assign(Object.create(null) as Record<string, unknown>, {
      ece: 0.08,
      sampleCount: 50,
      evaluatedAt: '2026-12-01T00:00:00Z',
    }) as unknown as DecisionCalibrationEvidence;

    const choiceMock = createMockFetch(() => makeChatCompletionResponse({
      pick: { choice: 'a', confidence: 0.88, probabilities: { a: 0.88, b: 0.12 } },
    }));
    const choiceAdapter = createOpenAiCompatibleFastAdapter({
      baseUrl: 'https://broker.local/v1',
      model: 'fast-advisory-model',
      apiKey: 'direct-token',
      calibrationEvidence: nullProtoCal,
      fetch: choiceMock.fetch,
    });
    const choiceRes = await choiceAdapter.evaluate({
      intent: 'route_evolution_strategy',
      state: { track: 't1' },
      questions: validateDecisionQuestions([{ type: 'choice', id: 'pick', prompt: 'Pick one', options: ['a', 'b'] }]),
    });
    assert.equal(choiceRes.effectiveProvider, 'openai-compatible-fast');
    assert.equal(choiceRes.confidence, 'high');
    assert.ok(choiceRes.outcomes[0]?.output.type === 'choice' && choiceRes.outcomes[0].output.choice === 'a');

    const scoreMock = createMockFetch(() => makeChatCompletionResponse({
      quality: { score: 1, confidence: 0.72, probabilities: [0.28, 0.72] },
    }));
    const scoreAdapter = createOpenAiCompatibleFastAdapter({
      baseUrl: 'https://broker.local/v1',
      model: 'fast-advisory-model',
      apiKey: 'direct-token',
      calibrationEvidence: VALID_CALIBRATION,
      fetch: scoreMock.fetch,
    });
    const scoreRes = await scoreAdapter.evaluate({
      intent: 'triage_candidate_diff',
      state: { diffLines: 12 },
      questions: validateDecisionQuestions([{ type: 'score', id: 'quality', prompt: 'Quality?', criteria: ['low', 'high'] }]),
    });
    assert.equal(scoreRes.effectiveProvider, 'openai-compatible-fast');
    assert.equal(scoreRes.mode, 'confirm');
    assert.equal(scoreRes.confidence, 'medium');

    const noulMock = createMockFetch(() => makeChatCompletionResponse({
      clone: { noul: 0.05 },
    }));
    const noulAdapter = createOpenAiCompatibleFastAdapter({
      baseUrl: 'https://broker.local/v1',
      model: 'fast-advisory-model',
      apiKey: 'direct-token',
      calibrationEvidence: VALID_CALIBRATION,
      fetch: noulMock.fetch,
    });
    const noulRes = await noulAdapter.evaluate({
      intent: 'advise_mutation_novelty',
      state: { similarity: 0.9 },
      questions: validateDecisionQuestions([{ type: 'noul', id: 'clone', prompt: 'Cosmetic clone?' }]),
    });
    assert.equal(noulRes.effectiveProvider, 'openai-compatible-fast');
    assert.equal(noulRes.confidence, 'high');
    assert.ok(noulRes.outcomes[0]?.output.type === 'noul' && noulRes.outcomes[0].output.affirmative === false);
  });
});

describe('openai-compatible-fast mandatory offline ECE calibration gating', () => {
  it('clamps confidence to low and falls back to deterministic with 0 network calls when calibrationEvidence is missing', async () => {
    const mock = createMockFetch(() => makeChatCompletionResponse({
      tier: { choice: 'fast', confidence: 0.99, probabilities: { fast: 0.99, balanced: 0.005, strongest: 0.005 } },
    }));

    for (const missingEvidence of [undefined, null] as const) {
      const adapter = createOpenAiCompatibleFastAdapter({
        baseUrl: 'http://127.0.0.1:8080/v1',
        model: 'fast-advisory-model',
        apiKey: 'secret-token',
        ...(missingEvidence === null ? { calibrationEvidence: null } : {}),
        fetch: mock.fetch,
      });
      const result = await adapter.evaluate({
        intent: 'route_capability_tier',
        state: { taskId: 'task.uncal' },
        questions: [MIXED_QUESTIONS[0] as DecisionQuestion],
        fallback: ctx => ({ selected: 'deterministic', reason: ctx.fallbackReason }),
      });
      assert.equal(mock.calls.length, 0);
      assert.equal(result.transportCalls, 0);
      assert.equal(result.effectiveProvider, 'deterministic');
      assert.equal(result.source, 'deterministic_fallback');
      assert.equal(result.mode, 'fallback');
      assert.equal(result.confidence, 'low');
      assert.equal(result.aggregateZone, 'low');
      assert.equal(result.aggregateAction, 'fallback');
      assert.equal(result.fallbackReason, 'uncalibrated_provider');
      assert.equal(result.calibration.calibrated, false);
      assert.equal(result.calibration.status, 'missing_evidence');
      assert.ok(typeof result.fallbackDetail === 'string' && result.fallbackDetail.length > 0);
      assert.deepEqual(result.value, { selected: 'deterministic', reason: 'uncalibrated_provider' });
    }
  });

  it('clamps confidence to low and falls back when ece > maxEce, sampleCount is insufficient, model mismatches, or evidence is malformed', async () => {
    const mock = createMockFetch(() => { throw new Error('must never be called when uncalibrated'); });

    const cases: ReadonlyArray<{
      readonly label: string;
      readonly evidence: unknown;
      readonly maxEce?: number;
      readonly minSampleCount?: number;
      readonly expectedStatus: string;
    }> = [
      { label: 'ece above default 0.08', evidence: { ...VALID_CALIBRATION, ece: 0.081 }, expectedStatus: 'ece_exceeded' },
      { label: 'ece above custom maxEce', evidence: { ...VALID_CALIBRATION, ece: 0.06 }, maxEce: 0.05, expectedStatus: 'ece_exceeded' },
      { label: 'sampleCount below minSampleCount', evidence: { ...VALID_CALIBRATION, sampleCount: 15 }, minSampleCount: 30, expectedStatus: 'insufficient_samples' },
      { label: 'model mismatch', evidence: { ...VALID_CALIBRATION, model: 'other-model' }, expectedStatus: 'model_mismatch' },
      { label: 'non-object evidence', evidence: 'bad-evidence', expectedStatus: 'malformed_evidence' },
      { label: 'NaN ece', evidence: { ...VALID_CALIBRATION, ece: Number.NaN }, expectedStatus: 'malformed_evidence' },
      { label: 'negative ece', evidence: { ...VALID_CALIBRATION, ece: -0.01 }, expectedStatus: 'malformed_evidence' },
      { label: 'zero sampleCount', evidence: { ...VALID_CALIBRATION, sampleCount: 0 }, expectedStatus: 'malformed_evidence' },
      { label: 'fractional sampleCount', evidence: { ...VALID_CALIBRATION, sampleCount: 12.5 }, expectedStatus: 'malformed_evidence' },
      { label: 'invalid evaluatedAt', evidence: { ...VALID_CALIBRATION, evaluatedAt: 'yesterday' }, expectedStatus: 'malformed_evidence' },
      { label: 'empty null-proto evidence', evidence: Object.create(null), expectedStatus: 'malformed_evidence' },
    ];

    for (const testCase of cases) {
      const adapter = createOpenAiCompatibleFastAdapter({
        baseUrl: 'http://127.0.0.1:8080/v1',
        model: 'fast-advisory-model',
        apiKey: 'secret-token',
        ...(testCase.maxEce !== undefined ? { maxEce: testCase.maxEce } : {}),
        ...(testCase.minSampleCount !== undefined ? { minSampleCount: testCase.minSampleCount } : {}),
        calibrationEvidence: testCase.evidence as DecisionCalibrationEvidence,
        fetch: mock.fetch,
      });
      const result = await adapter.evaluate({
        intent: 'route_capability_tier',
        state: { case: testCase.label },
        questions: [MIXED_QUESTIONS[0] as DecisionQuestion],
        fallback: () => 'deterministic',
      });
      assert.equal(mock.calls.length, 0, testCase.label);
      assert.equal(result.confidence, 'low', testCase.label);
      assert.equal(result.aggregateZone, 'low', testCase.label);
      assert.equal(result.effectiveProvider, 'deterministic', testCase.label);
      assert.equal(result.fallbackReason, 'uncalibrated_provider', testCase.label);
      assert.equal(result.calibration.status, testCase.expectedStatus, testCase.label);
      assert.equal(result.value, 'deterministic', testCase.label);
    }

    assert.equal(evaluateCalibrationEvidence(VALID_CALIBRATION, { maxEce: 2 }).status, 'malformed_evidence');
  });

  it('refuses uncalibrated direct DecisionClient.execute() pre-send with DECISION_UNCALIBRATED and 0 budget reserved', async () => {
    const mock = createMockFetch(() => makeChatCompletionResponse({}));
    const policy = validateDecisionPolicy({
      enabled: true,
      provider: 'openai-compatible-fast',
      disclosurePolicy: 'repo-approved-redacted-evidence',
    });
    const client = new DecisionClient({
      policy,
      transport: new HttpDecisionTransport({ fetch: mock.fetch }),
      apiKey: 'secret-token',
    });
    const budget = new DecisionBudgetTracker();
    await assert.rejects(
      () => client.execute({
        questions: [MIXED_QUESTIONS[0] as DecisionQuestion],
        stateBody: sanitizeDecisionState({ a: 1 }, policy),
        budget,
      }),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_UNCALIBRATED',
    );
    assert.equal(mock.calls.length, 0);
    assert.equal(budget.snapshot().totalInputTokens, 0);
  });
});

describe('openai-compatible-fast remote error and schema mismatch fallback clamping', () => {
  it('clamps to low confidence and falls back to deterministic on timeout', async () => {
    let aborted = false;
    const mock = createMockFetch((_req, signal) => new Promise<Response>((_resolve, reject) => {
      signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('aborted'));
      });
    }));
    const adapter = createOpenAiCompatibleFastAdapter({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fast-advisory-model',
      apiKey: 'secret-token',
      timeoutMs: 100,
      calibrationEvidence: VALID_CALIBRATION,
      fetch: mock.fetch,
    });
    const result = await adapter.evaluate({
      intent: 'route_capability_tier',
      state: { taskId: 'timeout-case' },
      questions: [MIXED_QUESTIONS[0] as DecisionQuestion],
      fallback: () => 'deterministic-timeout',
    });
    assert.equal(aborted, true);
    assert.equal(result.confidence, 'low');
    assert.equal(result.aggregateZone, 'low');
    assert.equal(result.effectiveProvider, 'deterministic');
    assert.equal(result.source, 'deterministic_fallback');
    assert.equal(result.fallbackReason, 'deadline_exceeded');
    assert.equal(result.value, 'deterministic-timeout');
  });

  it('clamps to low confidence and falls back without retry on HTTP 5xx and network errors', async () => {
    const http503 = createMockFetch(() => new Response('upstream error', { status: 503 }));
    const adapter503 = createOpenAiCompatibleFastAdapter({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fast-advisory-model',
      apiKey: 'secret-token',
      maxAttempts: 2,
      calibrationEvidence: VALID_CALIBRATION,
      fetch: http503.fetch,
    });
    const res503 = await adapter503.evaluate({
      intent: 'route_capability_tier',
      state: { taskId: 'http-503' },
      questions: [MIXED_QUESTIONS[0] as DecisionQuestion],
      fallback: () => 'deterministic-503',
    });
    assert.equal(http503.calls.length, 1);
    assert.equal(res503.confidence, 'low');
    assert.equal(res503.effectiveProvider, 'deterministic');
    assert.equal(res503.fallbackReason, 'transport_error');
    assert.equal(res503.value, 'deterministic-503');

    const netFail = createMockFetch(() => Promise.reject(new TypeError('ECONNREFUSED')));
    const adapterNet = createOpenAiCompatibleFastAdapter({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fast-advisory-model',
      apiKey: 'secret-token',
      calibrationEvidence: VALID_CALIBRATION,
      fetch: netFail.fetch,
    });
    const resNet = await adapterNet.evaluate({
      intent: 'route_capability_tier',
      state: { taskId: 'net-err' },
      questions: [MIXED_QUESTIONS[0] as DecisionQuestion],
    });
    assert.equal(resNet.confidence, 'low');
    assert.equal(resNet.effectiveProvider, 'deterministic');
    assert.equal(resNet.fallbackReason, 'transport_error');
    assert.equal(resNet.value, null);
  });

  it('clamps to low confidence and falls back on malformed JSON, refusals, and out-of-schema payloads', async () => {
    const badResponses: ReadonlyArray<{ readonly label: string; readonly response: () => Response }> = [
      {
        label: 'invalid JSON HTTP body',
        response: () => new Response('not-json', { status: 200 }),
      },
      {
        label: 'unparseable assistant message.content',
        response: () => new Response(JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: '```json {broken' } }],
        }), { status: 200 }),
      },
      {
        label: 'model refusal',
        response: () => new Response(JSON.stringify({
          choices: [{ index: 0, message: { role: 'assistant', content: null, refusal: 'cannot comply' } }],
        }), { status: 200 }),
      },
      {
        label: 'extra top-level key in content JSON',
        response: () => new Response(JSON.stringify({
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: JSON.stringify({
                answers: { tier: { choice: 'fast', confidence: 0.9, probabilities: { fast: 0.9, balanced: 0.05, strongest: 0.05 } } },
                extra: true,
              }),
            },
          }],
        }), { status: 200 }),
      },
      {
        label: 'undeclared choice option key',
        response: () => makeChatCompletionResponse({
          tier: { choice: 'turbo', confidence: 0.95, probabilities: { fast: 0.9, balanced: 0.05, strongest: 0.05 } },
        }),
      },
      {
        label: 'null choice when allowNone is false',
        response: () => makeChatCompletionResponse({
          tier: { choice: null, confidence: 0.95, probabilities: { fast: 0.9, balanced: 0.05, strongest: 0.05 } },
        }),
      },
      {
        label: 'probabilities not summing to 1',
        response: () => makeChatCompletionResponse({
          tier: { choice: 'fast', confidence: 0.95, probabilities: { fast: 0.9, balanced: 0.9, strongest: 0.1 } },
        }),
      },
      {
        label: 'extra unexpected key on answer',
        response: () => makeChatCompletionResponse({
          tier: { choice: 'fast', confidence: 0.95, probabilities: { fast: 0.9, balanced: 0.05, strongest: 0.05 }, reasoning: 'forbidden' },
        }),
      },
      {
        label: 'missing required question id',
        response: () => makeChatCompletionResponse({}),
      },
    ];

    for (const testCase of badResponses) {
      const mock = createMockFetch(testCase.response);
      const adapter = createOpenAiCompatibleFastAdapter({
        baseUrl: 'http://127.0.0.1:8080/v1',
        model: 'fast-advisory-model',
        apiKey: 'secret-token',
        calibrationEvidence: VALID_CALIBRATION,
        fetch: mock.fetch,
      });
      const result = await adapter.evaluate({
        intent: 'route_capability_tier',
        state: { case: testCase.label },
        questions: [MIXED_QUESTIONS[0] as DecisionQuestion],
        fallback: () => 'safe-deterministic',
      });
      assert.equal(result.confidence, 'low', testCase.label);
      assert.equal(result.aggregateZone, 'low', testCase.label);
      assert.equal(result.effectiveProvider, 'deterministic', testCase.label);
      assert.equal(result.fallbackReason, 'invalid_response', testCase.label);
      assert.equal(result.value, 'safe-deterministic', testCase.label);
    }
  });

  it('clamps low-confidence and allowNone null-choice answers to deterministic fallback', async () => {
    const lowMock = createMockFetch(() => makeChatCompletionResponse({
      tier: { choice: 'strongest', confidence: 0.42, probabilities: { fast: 0.3, balanced: 0.28, strongest: 0.42 } },
    }));
    const adapter = createOpenAiCompatibleFastAdapter({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fast-advisory-model',
      apiKey: 'secret-token',
      calibrationEvidence: VALID_CALIBRATION,
      fetch: lowMock.fetch,
    });
    const lowRes = await adapter.evaluate({
      intent: 'route_capability_tier',
      state: { taskId: 'low-conf' },
      questions: [MIXED_QUESTIONS[0] as DecisionQuestion],
      fallback: () => 'deterministic-low',
    });
    assert.equal(lowRes.confidence, 'low');
    assert.equal(lowRes.effectiveProvider, 'deterministic');
    assert.equal(lowRes.fallbackReason, 'low_confidence');
    assert.equal(lowRes.value, 'deterministic-low');

    const allowNoneQuestion = validateDecisionQuestions([
      { type: 'choice', id: 'tier', prompt: 'Tier?', options: { fast: 'Fast', balanced: 'Balanced' }, allowNone: true },
    ]);
    const noneMock = createMockFetch(() => makeChatCompletionResponse({
      tier: { choice: null, confidence: 0.99, probabilities: { fast: 0.5, balanced: 0.5 } },
    }));
    const noneAdapter = createOpenAiCompatibleFastAdapter({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fast-advisory-model',
      apiKey: 'secret-token',
      calibrationEvidence: VALID_CALIBRATION,
      fetch: noneMock.fetch,
    });
    const noneRes = await noneAdapter.evaluate({
      intent: 'route_capability_tier',
      state: { taskId: 'allow-none-null' },
      questions: allowNoneQuestion,
      fallback: () => 'deterministic-none',
    });
    assert.equal(noneRes.confidence, 'low');
    assert.equal(noneRes.effectiveProvider, 'deterministic');
    assert.equal(noneRes.fallbackReason, 'low_confidence');
    assert.equal(noneRes.value, 'deterministic-none');
  });
});

describe('DECISION_FORBIDDEN_AUTHORITY_INTENTS fail-closed enforcement', () => {
  it('rejects every forbidden authority intent across calibrated, uncalibrated, disabled, and router paths with 0 network calls', async () => {
    const mock = createMockFetch(() => { throw new Error('forbidden authority intent must never reach transport'); });
    const forbiddenIntents = [
      ...DECISION_FORBIDDEN_AUTHORITY_INTENTS,
      'promote_artifact',
      'override_budget',
      'bypass_license_policy',
      'certify_benchmark_receipt',
      '',
    ];

    const calibratedAdapter = createOpenAiCompatibleFastAdapter({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fast-advisory-model',
      apiKey: 'secret-token',
      calibrationEvidence: VALID_CALIBRATION,
      fetch: mock.fetch,
    });
    const uncalibratedAdapter = createOpenAiCompatibleFastAdapter({
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fast-advisory-model',
      apiKey: 'secret-token',
      calibrationEvidence: null,
      fetch: mock.fetch,
    });
    const disabledAdapter = createOpenAiCompatibleFastAdapter({
      enabled: false,
      baseUrl: 'http://127.0.0.1:8080/v1',
      model: 'fast-advisory-model',
      apiKey: 'secret-token',
      calibrationEvidence: VALID_CALIBRATION,
      fetch: mock.fetch,
    });

    for (const intent of forbiddenIntents) {
      for (const adapter of [calibratedAdapter, uncalibratedAdapter, disabledAdapter]) {
        await assert.rejects(
          () => adapter.evaluate({
            intent,
            state: { attempt: intent },
            questions: [MIXED_QUESTIONS[0] as DecisionQuestion],
            fallback: () => 'must-not-fallback',
          }),
          (error: unknown) => error instanceof DecisionError
            && error.code === 'DECISION_AUTHORITY_VIOLATION'
            && error.authorityViolation === true,
        );
      }

      await assert.rejects(
        () => evaluateDecision({
          policy: calibratedAdapter.policy,
          intent,
          state: { attempt: intent },
          questions: [MIXED_QUESTIONS[0] as DecisionQuestion],
          budget: new DecisionBudgetTracker(),
          transport: new HttpDecisionTransport({ fetch: mock.fetch }),
          apiKey: 'secret-token',
          fallback: () => 'must-not-fallback',
        }),
        (error: unknown) => error instanceof DecisionError
          && error.code === 'DECISION_AUTHORITY_VIOLATION'
          && error.authorityViolation === true,
      );

      const branches: readonly DecisionFanOutBranch[] = [
        { branchId: 'root', question: MIXED_QUESTIONS[0] as DecisionQuestion, dependsOn: null },
      ];
      await assert.rejects(
        () => evaluateSpeculativeFanOut({
          policy: calibratedAdapter.policy,
          intent,
          state: { attempt: intent },
          branches,
          budget: new DecisionBudgetTracker(),
          transport: new HttpDecisionTransport({ fetch: mock.fetch }),
          apiKey: 'secret-token',
          fallback: () => 'must-not-fallback',
        }),
        (error: unknown) => error instanceof DecisionError
          && error.code === 'DECISION_AUTHORITY_VIOLATION'
          && error.authorityViolation === true,
      );
    }

    assert.equal(mock.calls.length, 0);
  });
});

describe('openai-compatible-fast decision node and benchmark integration', () => {
  it('integrates with routeTaskCapability and routeEvolutionStrategy across calibrated and uncalibrated policies', async () => {
    const capMock = createMockFetch(() => makeChatCompletionResponse({
      'capability-tier': { choice: 'strongest', confidence: 0.94, probabilities: { fast: 0.02, balanced: 0.04, strongest: 0.94 } },
      'skill:run-tests': { noul: 0.92 },
    }));
    const calibratedPolicy = validateDecisionPolicy({
      enabled: true,
      provider: 'openai-compatible-fast',
      disclosurePolicy: 'repo-approved-redacted-evidence',
      model: 'fast-advisory-model',
      calibrationEvidence: VALID_CALIBRATION,
    });
    const capResult = await routeTaskCapability({
      policy: calibratedPolicy,
      state: { taskId: 'task.refactor' },
      budget: new DecisionBudgetTracker(),
      transport: new HttpDecisionTransport({ fetch: capMock.fetch }),
      apiKey: 'secret-token',
      task: {
        taskId: 'task.refactor',
        taskKind: 'code-refactor',
        estimatedFilesCount: 2,
        hasFailingTests: false,
        requiresArchitectureChange: false,
        candidateSkills: ['run-tests'],
      },
    });
    assert.equal(capResult.source, 'jev');
    assert.equal(capResult.tier, 'strongest');
    assert.deepEqual(capResult.skills, ['run-tests']);
    assert.equal(capMock.calls.length, 1);

    const uncalibratedPolicy = validateDecisionPolicy({
      enabled: true,
      provider: 'openai-compatible-fast',
      disclosurePolicy: 'repo-approved-redacted-evidence',
      model: 'fast-advisory-model',
    });
    const evoResult = await routeEvolutionStrategy({
      policy: uncalibratedPolicy,
      state: { generation: 2 },
      budget: new DecisionBudgetTracker(),
      transport: new HttpDecisionTransport({ fetch: capMock.fetch }),
      apiKey: 'secret-token',
      strategy: {
        operatorKind: 'norm',
        tensorRank: 2,
        dtype: 'bf16',
        declaredTracks: ['triton', 'cuda'],
        allowedMutationKinds: ['diff_tune', 'full_rewrite'],
        hardwareDiagnostics: { boundPipeline: 'hbm', occupancyPct: 30, localSpillBytes: 0 },
      },
    });
    assert.equal(evoResult.source, 'deterministic_fallback');
    assert.equal(evoResult.zone, 'low');
    assert.equal(evoResult.fallbackReason, 'uncalibrated_provider');
    assert.equal(evoResult.transportCalls, 0);
    assert.equal(capMock.calls.length, 1);
  });

  it('drives runControlledDecisionBenchmark with calibrated openai-compatible-fast', async () => {
    const report = await runControlledDecisionBenchmark({
      provider: 'openai-compatible-fast',
      policyOverrides: {
        model: 'fast-advisory-model',
        calibrationEvidence: VALID_CALIBRATION,
      },
    });
    assert.equal(report.evidenceScope, 'controlled_offline_fixture');
    for (const arm of report.arms) {
      assert.equal(arm.authorityViolationCount, 0);
    }
    const jevOn = report.arms.find(arm => arm.arm === 'jev_on');
    assert.ok(jevOn !== undefined && jevOn.passedCases === jevOn.totalCases);
  });

  it('enforces endpoint/baseUrl conflict, query-param rejection, provider-scoped options, stale calibration, and strict guards', async () => {
    // S12: reject query parameters in baseUrl
    assert.throws(
      () => resolveOpenAiChatCompletionsEndpoint('https://gateway.example.com/v1?api_key=sk-leak'),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_POLICY_INVALID',
    );

    // T3: reject conflicting endpoint and baseUrl
    assert.throws(
      () => createOpenAiCompatibleFastAdapter({
        baseUrl: 'https://a.example.com/v1',
        endpoint: 'https://b.example.com/v1/chat/completions',
      }),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_POLICY_INVALID',
    );

    // S11: reject fast-provider-only calibration fields on non-fast providers
    assert.throws(
      () => validateDecisionPolicy({
        provider: 'typesafe-jev',
        maxEce: 0.05,
      }),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_POLICY_INVALID',
    );

    // T4 / S8: malformed calibrationEvidence never leaves an untyped sentinel on policy.calibrationEvidence
    const malformedPolicy = validateDecisionPolicy({
      enabled: true,
      provider: 'openai-compatible-fast',
      disclosurePolicy: 'repo-approved-redacted-evidence',
      calibrationEvidence: 'not-an-object' as unknown as DecisionCalibrationEvidence,
    });
    assert.equal(malformedPolicy.calibrationEvidence, null);
    assert.equal(typeof malformedPolicy.calibrationEvidenceMalformedReason, 'string');

    // S1: optional maxCalibrationAgeMs enforces stale_evidence fail-closed (both expired and future-dated) and updates dynamically via getter
    let clockMs = Date.parse(VALID_CALIBRATION.evaluatedAt) + 10_000;
    const dynamicAdapter = createOpenAiCompatibleFastAdapter({
      endpoint: '  http://127.0.0.1:8080/v1/chat/completions  ',
      model: 'fast-advisory-model',
      apiKey: 'secret-token',
      calibrationEvidence: VALID_CALIBRATION,
      maxCalibrationAgeMs: 60_000,
      now: () => clockMs,
    });
    assert.equal(dynamicAdapter.policy.endpoint, 'http://127.0.0.1:8080/v1/chat/completions');
    assert.equal(dynamicAdapter.calibration.calibrated, true);
    clockMs = Date.parse(VALID_CALIBRATION.evaluatedAt) + 120_000;
    assert.equal(dynamicAdapter.calibration.calibrated, false);
    assert.equal(dynamicAdapter.calibration.status, 'stale_evidence');
    clockMs = Date.parse(VALID_CALIBRATION.evaluatedAt) - 10_000;
    assert.equal(dynamicAdapter.calibration.calibrated, false);
    assert.equal(dynamicAdapter.calibration.status, 'stale_evidence');

    // R2-T1: direct endpoint rejects query parameters and embedded credentials
    assert.throws(
      () => createOpenAiCompatibleFastAdapter({
        endpoint: 'https://gateway.example.com/v1/chat/completions?api_key=sk-secret',
      }),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_POLICY_INVALID',
    );
    assert.throws(
      () => validateDecisionPolicy({
        provider: 'openai-compatible-fast',
        endpoint: 'https://user:pass@gateway.example.com/v1/chat/completions',
      }),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_POLICY_INVALID',
    );
    assert.throws(
      () => validateDecisionPolicy({
        provider: 'openai-compatible-fast',
        endpoint: 'https://gateway.example.com/v1/chat/completions#frag',
      }),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_POLICY_INVALID',
    );
    assert.throws(
      () => resolveOpenAiChatCompletionsEndpoint('https://gateway.example.com/v1#frag'),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_POLICY_INVALID',
    );

    // S9: parseOpenAiCompatibleFastResponse guards 1-criterion score questions against divide-by-zero
    const validPolicy = validateDecisionPolicy({
      enabled: true,
      provider: 'openai-compatible-fast',
      disclosurePolicy: 'repo-approved-redacted-evidence',
      model: 'fast-advisory-model',
      calibrationEvidence: VALID_CALIBRATION,
    });
    assert.throws(
      () => parseOpenAiCompatibleFastResponse(
        [{ type: 'score', id: 's1', prompt: 'Score?', criteria: ['only-one'] }],
        makeChatCompletionResponse({ s1: { score: 0, confidence: 0.9, probabilities: [1] } }),
        validPolicy,
      ),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_RESPONSE_INVALID',
    );

    // T2: DecisionClient.execute classifies malformed stateBody as DECISION_SCHEMA_INVALID when using sdkAdapter
    const client = new DecisionClient({
      policy: validPolicy,
      sdkAdapter: { evaluate: async () => ({}) },
    });
    await assert.rejects(
      () => client.execute({
        stateBody: '{not-valid-json',
        questions: [{ type: 'noul', id: 'q1', prompt: 'Ok?' }],
        budget: new DecisionBudgetTracker(),
      }),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_SCHEMA_INVALID',
    );

    // S7: assertDecisionAuthorityBoundary accepts unknown runtime values safely
    assert.throws(
      () => assertDecisionAuthorityBoundary(42),
      (error: unknown) => error instanceof DecisionError && error.code === 'DECISION_AUTHORITY_VIOLATION',
    );
  });
});
