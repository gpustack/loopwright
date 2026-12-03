import { DecisionBudgetTracker, HttpDecisionTransport, type DecisionBudgetLedgerPort } from './client.js';
import {
  buildOpenAiCompatibleFastResponseSchema,
  evaluateCalibrationEvidence,
  evaluatePolicyCalibrationGate,
  formatOpenAiCompatibleFastRequest,
  parseOpenAiCompatibleFastResponse,
  resolveOpenAiChatCompletionsEndpoint,
} from './openai-compatible-fast-wire.js';
import type { DecisionScrubber } from './redaction.js';
import { evaluateDecision, type DecisionEvaluationResult, type DecisionFallbackContext } from './router.js';
import { validateDecisionPolicy } from './schema.js';
import {
  assertDecisionAuthorityBoundary,
  DECISION_DEFAULT_MAX_ECE,
  DECISION_PROVIDER_DEFAULTS,
  DEFAULT_DECISION_POLICY,
  DecisionError,
} from './types.js';
import type {
  DecisionCalibrationCheckResult,
  DecisionCalibrationEvidence,
  DecisionConfidenceZone,
  DecisionDisclosurePolicy,
  DecisionFallbackReason,
  DecisionFetch,
  DecisionPolicyConfig,
  DecisionQuestion,
  DecisionTransport,
} from './types.js';

export {
  buildOpenAiCompatibleFastResponseSchema,
  evaluateCalibrationEvidence,
  evaluatePolicyCalibrationGate,
  formatOpenAiCompatibleFastRequest,
  parseOpenAiCompatibleFastResponse,
  resolveOpenAiChatCompletionsEndpoint,
};
export type { EvaluateCalibrationEvidenceOptions } from './openai-compatible-fast-wire.js';

/** Configuration for an `openai-compatible-fast` calibrated advisory decision adapter. */
export interface OpenAiCompatibleFastConfig {
  readonly baseUrl?: string;
  readonly endpoint?: string;
  readonly model?: string;
  readonly apiKey?: string;
  readonly apiKeyEnv?: string;
  readonly timeoutMs?: number;
  readonly maxAttempts?: 1 | 2;
  readonly minConfidence?: number;
  readonly confirmThreshold?: number;
  readonly disclosurePolicy?: DecisionDisclosurePolicy;
  readonly enabled?: boolean;
  readonly maxEce?: number;
  readonly minSampleCount?: number;
  readonly maxCalibrationAgeMs?: number;
  readonly calibrationEvidence?: DecisionCalibrationEvidence | null;
  readonly fetch?: DecisionFetch;
  readonly transport?: DecisionTransport;
  readonly now?: () => number;
}

/** Single advisory evaluation request dispatched through `OpenAiCompatibleFastDecisionAdapter`. */
export interface OpenAiCompatibleFastEvaluationRequest<T = unknown> {
  /** Advisory intent; validated fail-closed against `DECISION_FORBIDDEN_AUTHORITY_INTENTS`. */
  readonly intent: string;
  readonly state: unknown;
  readonly questions: readonly DecisionQuestion[];
  readonly budget?: DecisionBudgetLedgerPort;
  readonly scrubber?: DecisionScrubber;
  readonly fallback?: (context: DecisionFallbackContext) => T;
}

/** Calibrated advisory evaluation result with explicit deterministic-fallback metadata. */
export interface OpenAiCompatibleFastEvaluationResult<T = unknown> extends DecisionEvaluationResult<T> {
  readonly provider: 'openai-compatible-fast';
  readonly effectiveProvider: 'openai-compatible-fast' | 'deterministic';
  readonly confidence: DecisionConfidenceZone;
  readonly calibration: DecisionCalibrationCheckResult;
  readonly fallbackDetail: string | null;
}

function describeFallbackReason(
  reason: DecisionFallbackReason,
  calibration: DecisionCalibrationCheckResult,
): string | null {
  switch (reason) {
    case null: return null;
    case 'uncalibrated_provider': return calibration.reason ?? 'offline ECE calibration gating failed';
    case 'policy_disabled': return 'decision policy is disabled';
    case 'deadline_exceeded': return 'remote openai-compatible-fast call exceeded timeoutMs deadline';
    case 'transport_error': return 'remote openai-compatible-fast transport or HTTP call failed';
    case 'invalid_response': return 'remote openai-compatible-fast response was unparseable or out-of-schema';
    case 'low_confidence': return 'remote openai-compatible-fast answer fell below confidence threshold';
    case 'budget_exceeded': return 'decision token or cost budget exceeded';
    case 'disclosure_violation': return 'state violated decision disclosure or secret-redaction policy';
    case 'invalid_state': return 'decision state or question batch was structurally invalid';
    case 'unsupported_primitive': return 'requested primitive is unsupported on openai-compatible-fast';
  }
}

/**
 * Calibrated `openai-compatible-fast` advisory System-One decision adapter:
 * - Forces `temperature: 0` and strict OpenAI Structured Outputs JSON schemas (`choice`, `score`, `noul`).
 * - Enforces mandatory offline ECE calibration gating (`ece <= maxEce` and valid `sampleCount`).
 * - Clamps uncalibrated, timed-out, HTTP-failed, unparseable, or out-of-schema calls to `'low'`
 *   confidence and falls back automatically to `'deterministic'` with structured fallback metadata.
 * - Rejects every intent in `DECISION_FORBIDDEN_AUTHORITY_INTENTS` fail-closed regardless of mode or calibration.
 */
export class OpenAiCompatibleFastDecisionAdapter {
  readonly #policy: DecisionPolicyConfig;
  readonly #calibration: DecisionCalibrationCheckResult;
  readonly #transport: DecisionTransport;
  readonly #apiKey: string | undefined;
  readonly #now: (() => number) | undefined;

  constructor(config: OpenAiCompatibleFastConfig = {}) {
    const defaults = DECISION_PROVIDER_DEFAULTS['openai-compatible-fast'];
    const fastOptions: Record<string, unknown> = {
      maxEce: config.maxEce ?? DECISION_DEFAULT_MAX_ECE,
      ...(config.baseUrl !== undefined ? { baseUrl: config.baseUrl } : {}),
      ...(config.apiKeyEnv !== undefined ? { apiKeyEnv: config.apiKeyEnv } : {}),
      ...(config.minSampleCount !== undefined ? { minSampleCount: config.minSampleCount } : {}),
      ...(config.maxCalibrationAgeMs !== undefined ? { maxCalibrationAgeMs: config.maxCalibrationAgeMs } : {}),
      ...(Object.prototype.hasOwnProperty.call(config, 'calibrationEvidence')
        ? { calibrationEvidence: config.calibrationEvidence ?? null }
        : {}),
    };
    let explicitEndpoint: string | undefined;
    if (config.endpoint !== undefined && config.baseUrl !== undefined) {
      const normalizedFromBase = resolveOpenAiChatCompletionsEndpoint(config.baseUrl);
      if (config.endpoint.trim() !== normalizedFromBase) {
        throw new DecisionError(
          'DECISION_POLICY_INVALID',
          'conflicting endpoint and baseUrl provided; specify only one or ensure endpoint matches the resolved baseUrl',
        );
      }
      explicitEndpoint = config.endpoint.trim();
    } else if (config.endpoint !== undefined) {
      explicitEndpoint = config.endpoint;
    }
    this.#policy = validateDecisionPolicy({
      enabled: config.enabled ?? true,
      provider: 'openai-compatible-fast',
      disclosurePolicy: config.disclosurePolicy ?? 'repo-approved-redacted-evidence',
      ...(explicitEndpoint !== undefined ? { endpoint: explicitEndpoint } : {}),
      model: config.model ?? defaults.model,
      hardDeadlineMs: config.timeoutMs ?? DEFAULT_DECISION_POLICY.hardDeadlineMs,
      maxAttempts: config.maxAttempts ?? DEFAULT_DECISION_POLICY.maxAttempts,
      minConfidence: config.minConfidence ?? DEFAULT_DECISION_POLICY.minConfidence,
      confirmThreshold: config.confirmThreshold ?? DEFAULT_DECISION_POLICY.confirmThreshold,
      fallbackRole: 'deterministic',
      onFallbackUnavailable: 'deterministic_default',
      openAiCompatibleFastOptions: fastOptions,
    });
    this.#calibration = evaluatePolicyCalibrationGate(this.#policy, config.now);
    this.#transport = config.transport ?? new HttpDecisionTransport(
      config.fetch !== undefined ? { fetch: config.fetch } : {},
    );
    this.#apiKey = config.apiKey;
    this.#now = config.now;
  }

  get policy(): DecisionPolicyConfig {
    return this.#policy;
  }

  get calibration(): DecisionCalibrationCheckResult {
    return this.#calibration;
  }

  async evaluate<T = unknown>(
    request: OpenAiCompatibleFastEvaluationRequest<T>,
  ): Promise<OpenAiCompatibleFastEvaluationResult<T>> {
    // Authority boundary runs first and fail-closed regardless of provider mode or calibration evidence.
    assertDecisionAuthorityBoundary(request.intent);
    const evaluation = await evaluateDecision<T>({
      policy: this.#policy,
      intent: request.intent,
      state: request.state,
      questions: request.questions,
      budget: request.budget ?? new DecisionBudgetTracker(),
      transport: this.#transport,
      ...(request.scrubber !== undefined ? { scrubber: request.scrubber } : {}),
      ...(this.#apiKey !== undefined ? { apiKey: this.#apiKey } : {}),
      ...(this.#now !== undefined ? { now: this.#now } : {}),
      ...(request.fallback !== undefined ? { fallback: request.fallback } : {}),
    });
    const calibration = evaluation.calibration ?? this.#calibration;
    const usedModel = evaluation.source === 'jev' && evaluation.fallbackReason === null;
    const confidence: DecisionConfidenceZone = usedModel && evaluation.aggregateZone !== null
      ? evaluation.aggregateZone
      : 'low';
    return {
      ...evaluation,
      provider: 'openai-compatible-fast',
      effectiveProvider: usedModel ? 'openai-compatible-fast' : 'deterministic',
      confidence,
      aggregateZone: usedModel ? evaluation.aggregateZone : 'low',
      aggregateAction: usedModel ? evaluation.aggregateAction : 'fallback',
      calibration,
      fallbackDetail: describeFallbackReason(evaluation.fallbackReason, calibration),
    };
  }
}

/** Create a calibrated `openai-compatible-fast` advisory decision adapter. */
export function createOpenAiCompatibleFastAdapter(
  config: OpenAiCompatibleFastConfig = {},
): OpenAiCompatibleFastDecisionAdapter {
  return new OpenAiCompatibleFastDecisionAdapter(config);
}
