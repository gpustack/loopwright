import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  DEFAULT_AUTH_FAILED_TOKEN_COOLDOWN_MS,
  DEFAULT_EXHAUSTED_TOKEN_COOLDOWN_MS,
  DEFAULT_RATE_LIMITED_TOKEN_COOLDOWN_MS,
  DEFAULT_TRANSIENT_PROBE_COOLDOWN_MS,
  ProviderTokenPool,
  ProviderTokenPoolRegistry,
  SecretScrubber,
  classifyTokenFailoverError,
  classifyTokenFailoverResponse,
  executeWithTokenFailover,
  isQuotaOrBalanceExhaustedMessage,
  parseRetryAfterMs,
  parseTokenPoolInput,
  shouldSkipRateLimitRetry,
  type TokenFailoverEvent,
} from '../src/index.js';

const TOK_A = 'tok_alpha_111111111111';
const TOK_B = 'tok_beta__222222222222';
const TOK_C = 'tok_gamma_333333333333';
const TOK_UNKNOWN = 'tok_unknown_9999999999';

describe('token-pool.ts: parsing, error classification, sticky failover, startup probing, and redaction', () => {
  it('parses comma/newline pools, deduplicates in order, enforces bounds, and registers all secrets immediately', () => {
    const scrubber = new SecretScrubber();
    const tokens = parseTokenPoolInput(
      ` ${TOK_A} , ${TOK_B}\n${TOK_A}\r\n , ${TOK_C} `,
      { scrubber, envName: 'ZAI_API_KEY' },
    );
    assert.deepEqual(tokens, [TOK_A, TOK_B, TOK_C]);
    for (const tok of [TOK_A, TOK_B, TOK_C]) {
      assert.equal(scrubber.containsSecret(tok), true);
      assert.equal(scrubber.scrub(`leaked=${tok}`), 'leaked=[scrubbed]');
    }

    assert.deepEqual(parseTokenPoolInput(undefined), []);
    assert.deepEqual(parseTokenPoolInput(' , \n '), []);

    // Invalid vault character is STILL registered into scrubber before throwing.
    const badSecret = 'tok_bad_secret_with$char!';
    assert.throws(
      () => parseTokenPoolInput(badSecret, { strictVaultCharacters: true, scrubber, envName: 'ZAI_API_KEY' }),
      /invalid characters/,
    );
    assert.equal(scrubber.containsSecret(badSecret), true);

    // Enforces maxTokens cap.
    const overCap = Array.from({ length: 5 }, (_, i) => `tok_slot_${String(i).padStart(12, '0')}`);
    assert.throws(
      () => parseTokenPoolInput(overCap, { maxTokens: 4 }),
      /exceeds maximum of 4/,
    );
  });

  it('classifies HTTP 402, 429 quota vs rate-limit, 401/403 short cooldown, and 400/stream structured Z.AI codes without matching echoed text', () => {
    // 1. HTTP 402 -> exhausted quota
    const c402 = classifyTokenFailoverResponse({ status: 402, bodyText: '{"error":{"message":"payment required"}}' });
    assert.equal(c402.shouldRotate, true);
    assert.equal(c402.exhausted, true);
    assert.equal(c402.severity, 'quota_exhausted');
    assert.equal(c402.reasonCode, 'HTTP_402_QUOTA_EXHAUSTED');

    // 2. HTTP 429 quota vs transient 429 with Retry-After
    const c429Quota = classifyTokenFailoverResponse({
      status: 429,
      bodyText: JSON.stringify({ error: { code: 'insufficient_quota', message: 'You exceeded your current quota' } }),
    });
    assert.equal(c429Quota.shouldRotate, true);
    assert.equal(c429Quota.exhausted, true);
    assert.equal(c429Quota.severity, 'quota_exhausted');
    assert.equal(c429Quota.reasonCode, 'HTTP_429_QUOTA_EXHAUSTED');

    const c429Transient = classifyTokenFailoverResponse({
      status: 429,
      bodyText: JSON.stringify({ error: { code: 'rate_limit_exceeded', message: 'Slow down' } }),
      retryAfterHeader: '12.5',
    });
    assert.equal(c429Transient.shouldRotate, true);
    assert.equal(c429Transient.exhausted, false);
    assert.equal(c429Transient.severity, 'rate_limited');
    assert.equal(c429Transient.reasonCode, 'HTTP_429_RATE_LIMITED');
    assert.equal(c429Transient.retryAfterMs, 12_500);

    // 3. HTTP 401 / 403 -> auth_failed (short cooldown, exhausted=false)
    for (const status of [401, 403] as const) {
      const cAuth = classifyTokenFailoverResponse({ status, bodyText: '{"error":{"message":"invalid api key"}}' });
      assert.equal(cAuth.shouldRotate, true);
      assert.equal(cAuth.exhausted, false);
      assert.equal(cAuth.severity, 'auth_failed');
      assert.equal(cAuth.reasonCode, `HTTP_${status}_AUTH_FAILED`);
    }

    // 4. HTTP 400 structured Z.AI codes 1113/1308/1309/1310 and Chinese balance text
    for (const code of ['1113', '1308', '1309', '1310']) {
      const cZai = classifyTokenFailoverResponse({
        status: 400,
        bodyText: JSON.stringify({ error: { code, message: 'provider balance issue' } }),
      });
      assert.equal(cZai.shouldRotate, true, `expected Z.AI code ${code} to rotate`);
      assert.equal(cZai.exhausted, true);
      assert.equal(cZai.severity, 'quota_exhausted');
      assert.equal(cZai.reasonCode, 'HTTP_400_QUOTA_EXHAUSTED');
    }

    const cZh = classifyTokenFailoverResponse({
      status: 400,
      bodyText: JSON.stringify({ error: { code: '9999', message: '余额不足或无可用资源包' } }),
    });
    assert.equal(cZh.shouldRotate, true);
    assert.equal(cZh.exhausted, true);

    // 5. Stream error with structured quota JSON
    const cStream = classifyTokenFailoverError({
      code: 'LLM_STREAM_ERROR',
      message: 'stream aborted: {"error":{"code":"1308","message":"quota limit reached"}}',
    });
    assert.equal(cStream.shouldRotate, true);
    assert.equal(cStream.exhausted, true);
    assert.equal(cStream.reasonCode, 'STREAM_QUOTA_EXHAUSTED');

    // 6. Negative cases: plain 400, 5xx, wall-budget exhausted, and echoed non-error prompt text!
    const cPlain400 = classifyTokenFailoverResponse({
      status: 400,
      bodyText: JSON.stringify({ error: { code: 'invalid_request_error', message: 'Line 1113 syntax error near token 1308' } }),
    });
    assert.equal(cPlain400.shouldRotate, false);

    // Non-error completion JSON echoing Z.AI codes and quota keywords inside assistant text must NEVER match!
    const echoedCompletion = JSON.stringify({
      id: 'chatcmpl-1',
      choices: [
        {
          message: {
            role: 'assistant',
            content: 'Handle error {"error":{"code":"1113","message":"insufficient_quota 余额不足"}} cleanly.',
          },
        },
      ],
    });
    assert.equal(isQuotaOrBalanceExhaustedMessage(echoedCompletion), false);

    // Plain non-JSON prose containing bare number 1113 must NOT match.
    assert.equal(isQuotaOrBalanceExhaustedMessage('Processed 1113 rows and 1308 items in 1309ms'), false);

    // Truncated JSON error fragment containing explicit "code":"1113" DOES match.
    assert.equal(isQuotaOrBalanceExhaustedMessage('{"error":{"code":"1113","message":"trunc'), true);

    // Wall-budget exhausted, 500, and null-prototype non-rotatable error objects never rotate.
    assert.equal(classifyTokenFailoverError({ code: 'LLM_WALL_BUDGET_EXHAUSTED', httpStatus: 429 }).shouldRotate, false);
    assert.equal(classifyTokenFailoverError({ code: 'LLM_HTTP_503', httpStatus: 503, message: 'service unavailable' }).shouldRotate, false);
    const nullProtoErr = Object.assign(Object.create(null) as Record<string, unknown>, {
      code: 'LLM_HTTP_402',
      message: 'payment required',
    });
    assert.equal(classifyTokenFailoverError(nullProtoErr).shouldRotate, true);

    // shouldSkipRateLimitRetry helper
    assert.equal(shouldSkipRateLimitRetry(429, '{"error":{"code":"rate_limit"}}', true), true);
    assert.equal(shouldSkipRateLimitRetry(429, '{"error":{"code":"rate_limit"}}', false), false);
    assert.equal(shouldSkipRateLimitRetry(429, '{"error":{"code":"insufficient_quota"}}', false), true);
    assert.equal(shouldSkipRateLimitRetry(500, '{"error":{"code":"insufficient_quota"}}', true), false);

    // Retry-After date parsing
    assert.equal(parseRetryAfterMs('Sat, 02 Jan 2027 00:00:30 GMT', { nowMs: Date.parse('Sat, 02 Jan 2027 00:00:00 GMT') }), 30_000);
  });

  it('enforces sticky rotation, tiered cooldowns, cooldown expiry, earliest-expiry fallback, unknown failed-token guard, and secret-free snapshots', () => {
    let now = 100_000;
    const scrubber = new SecretScrubber();
    const pool = new ProviderTokenPool([TOK_A, TOK_B, TOK_C], {
      provider: 'zai',
      scrubber,
      clock: () => now,
    });

    // Sticky on slot 0 across repeated resolutions
    assert.equal(pool.getActiveToken().token, TOK_A);
    assert.equal(pool.getActiveToken().slot, 0);
    assert.equal(pool.hasAlternateHealthyToken(), true);

    // Unknown failed-token guard: zero mutation!
    const unknownRot = pool.rotate(TOK_UNKNOWN, { exhausted: true, reason: 'HTTP_402_QUOTA_EXHAUSTED' });
    assert.equal(unknownRot.rotated, false);
    assert.equal(unknownRot.fromSlot, -1);
    assert.equal(unknownRot.toSlot, -1);
    assert.equal(pool.activeSlot, 0);
    assert.equal(pool.getActiveToken().token, TOK_A);

    // Rotate slot 0 on quota exhaustion (30 min cooldown) -> sticks to slot 1
    const r1 = pool.rotate(TOK_A, { exhausted: true, severity: 'quota_exhausted', reason: 'HTTP_402_QUOTA_EXHAUSTED' });
    assert.equal(r1.rotated, true);
    assert.equal(r1.fromSlot, 0);
    assert.equal(r1.toSlot, 1);
    assert.equal(r1.nextToken, TOK_B);
    assert.equal(r1.cooldownUntilMs, now + DEFAULT_EXHAUSTED_TOKEN_COOLDOWN_MS);
    assert.equal(pool.getActiveToken().token, TOK_B);
    assert.equal(pool.getActiveToken().slot, 1);

    // Rotate slot 1 on 401 auth failure (60s short cooldown) -> sticks to slot 2
    now += 1_000;
    const r2 = pool.rotate(TOK_B, { exhausted: false, severity: 'auth_failed', reason: 'HTTP_401_AUTH_FAILED' });
    assert.equal(r2.rotated, true);
    assert.equal(r2.fromSlot, 1);
    assert.equal(r2.toSlot, 2);
    assert.equal(r2.nextToken, TOK_C);
    assert.equal(r2.cooldownUntilMs, now + DEFAULT_AUTH_FAILED_TOKEN_COOLDOWN_MS);
    assert.equal(pool.hasAlternateHealthyToken(), false);

    // Rotate slot 2 on transient 429 (60s cooldown, expires after slot 1) -> all cooling down
    now += 5_000;
    const r3 = pool.rotate(TOK_C, { exhausted: false, severity: 'rate_limited', reason: 'HTTP_429_RATE_LIMITED' });
    assert.equal(r3.rotated, false);
    assert.equal(r3.nextToken, null);
    assert.equal(r3.cooldownUntilMs, now + DEFAULT_RATE_LIMITED_TOKEN_COOLDOWN_MS);

    // Earliest-expiry fallback: slot 1 expires at 101_000 + 60_000 = 161_000 (earliest of 1_900_000, 161_000, 166_000)
    const fallback = pool.getActiveToken();
    assert.equal(fallback.allCoolingDown, true);
    assert.equal(fallback.slot, 1);
    assert.equal(fallback.token, TOK_B);
    assert.equal(fallback.earliestExpiryMs, 161_000);

    // Cooldown expiry restores slot 1 to healthy automatically; markHealthy resets failureCount
    now = 161_000;
    const recovered = pool.getActiveToken();
    assert.equal(recovered.allCoolingDown, false);
    assert.equal(recovered.slot, 1);
    assert.equal(recovered.token, TOK_B);
    assert.equal(pool.markHealthy(1), true);
    assert.equal(pool.getSnapshot().slots[1]?.failureCount, 0);

    // Snapshots and JSON.stringify(pool) NEVER contain raw tokens!
    const serialized = JSON.stringify(pool);
    for (const tok of [TOK_A, TOK_B, TOK_C]) {
      assert.equal(serialized.includes(tok), false, 'pool JSON snapshot must never expose tokens');
    }
    const snap = pool.getSnapshot();
    assert.equal(snap.provider, 'zai');
    assert.equal(snap.poolSize, 3);
    assert.equal(snap.activeSlot, 1);
    assert.equal(snap.healthyCount, 1);
    assert.equal(snap.slots[0]?.healthy, false);
    assert.equal(snap.slots[1]?.healthy, true);
  });

  it('probes startup slots, seeds failed startup slots onto cooldown, and skips single-slot probes by default', async () => {
    const now = 50_000;
    const scrubber = new SecretScrubber();

    // Single-slot fast path
    let probeCalls = 0;
    const singlePool = new ProviderTokenPool([TOK_A], { scrubber, clock: () => now });
    const singleRes = await singlePool.probeStartup(async () => {
      probeCalls += 1;
      return { ok: true, status: 200 };
    });
    assert.equal(singleRes.ok, true);
    assert.equal(singleRes.probed, false);
    assert.equal(probeCalls, 0);

    // Multi-slot probe: slot 0 returns Z.AI 1113 (exhausted), slot 1 returns 200 OK
    const pool = new ProviderTokenPool([TOK_A, TOK_B, TOK_C], {
      provider: 'zai',
      scrubber,
      clock: () => now,
    });
    const probeRes = await pool.probeStartup(async token => {
      if (token === TOK_A) {
        return {
          ok: false,
          status: 400,
          bodyText: JSON.stringify({ error: { code: '1113', message: `Insufficient balance for ${TOK_A}` } }),
          reason: `http_400_1113_${TOK_A}`,
        };
      }
      return { ok: true, status: 200, reason: 'ok' };
    });

    assert.equal(probeRes.ok, true);
    assert.equal(probeRes.probed, true);
    assert.equal(probeRes.slot, 1);
    assert.equal(probeRes.token, TOK_B);
    assert.equal(probeRes.attempts.length, 2);
    assert.equal(probeRes.attempts[0]?.exhausted, true);
    assert.equal(probeRes.attempts[0]?.reason.includes(TOK_A), false, 'probe reasons must scrub secrets');
    assert.equal(pool.activeSlot, 1);
    // Slot 0 was seeded onto 30m exhausted cooldown immediately!
    const snap = pool.getSnapshot();
    assert.equal(snap.slots[0]?.healthy, false);
    assert.equal(snap.slots[0]?.cooldownUntilMs, now + DEFAULT_EXHAUSTED_TOKEN_COOLDOWN_MS);
    assert.equal(snap.slots[1]?.healthy, true);
    assert.equal(snap.slots[2]?.healthy, true);

    // Hanging probeFn is bounded by hard slot timeout and late rejections never cause unhandledRejection
    let unhandledRejectionSeen = false;
    const onUnhandled = (): void => { unhandledRejectionSeen = true; };
    process.once('unhandledRejection', onUnhandled);
    let rejectLateProbe: ((err: Error) => void) | undefined;
    try {
      const hangPool = new ProviderTokenPool([TOK_A, TOK_B], {
        provider: 'zai',
        scrubber,
        clock: () => now,
      });
      const hangRes = await hangPool.probeStartup(
        async token => {
          if (token === TOK_A) {
            return await new Promise((_, reject) => {
              rejectLateProbe = reject;
            });
          }
          return { ok: true, status: 200, reason: 'ok' };
        },
        { perSlotTimeoutMs: 60, totalTimeoutMs: 500 },
      );
      assert.equal(hangRes.ok, true);
      assert.equal(hangRes.slot, 1);
      assert.equal(hangRes.attempts[0]?.reason, 'probe_slot_timeout');
      assert.equal(hangPool.getSnapshot().slots[0]?.cooldownUntilMs, now + DEFAULT_TRANSIENT_PROBE_COOLDOWN_MS);

      rejectLateProbe?.(new Error('late probe network abort'));
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(unhandledRejectionSeen, false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('preserves active slot and cooldown state across ProviderTokenPoolRegistry refreshes', () => {
    const now = 20_000;
    const registry = new ProviderTokenPoolRegistry({ clock: () => now });
    registry.sync('zai', `${TOK_A},${TOK_B}`);
    const rot = registry.rotateToken('zai', TOK_A, { exhausted: true, reason: 'HTTP_402_QUOTA_EXHAUSTED' });
    assert.equal(rot.rotated, true);
    assert.equal(rot.toSlot, 1);

    // Refresh adds TOK_C while retaining TOK_A and TOK_B
    const refreshed = registry.sync('zai', [TOK_A, TOK_B, TOK_C]);
    assert.equal(refreshed.activeSlot, 1);
    assert.equal(refreshed.getActiveToken().token, TOK_B);
    assert.equal(refreshed.getSnapshot().slots[0]?.healthy, false);
    assert.equal(refreshed.getSnapshot().slots[2]?.healthy, true);
  });

  it('executes mid-run hot failover with executeWithTokenFailover and respects wall-budget margin', async () => {
    const now = 1_000;
    const pool = new ProviderTokenPool([TOK_A, TOK_B, TOK_C], {
      provider: 'zai',
      clock: () => now,
    });
    const events: TokenFailoverEvent[] = [];
    const seenTokens: string[] = [];

    const result = await executeWithTokenFailover({
      pool,
      remainingWallBudgetMs: () => 30_000,
      onFailover: ev => events.push(ev),
      executeAttempt: async token => {
        seenTokens.push(token);
        if (token === TOK_A) {
          throw Object.assign(new Error('{"error":{"code":"1113","message":"Insufficient balance"}}'), {
            code: 'LLM_HTTP_400',
            httpStatus: 400,
          });
        }
        if (token === TOK_B) {
          throw Object.assign(new Error('rate limited'), { code: 'LLM_HTTP_429', httpStatus: 429 });
        }
        return 'ok-from-gamma';
      },
    });

    assert.equal(result.value, 'ok-from-gamma');
    assert.equal(result.slot, 2);
    assert.equal(result.attempts, 3);
    assert.equal(result.failovers, 2);
    assert.deepEqual(seenTokens, [TOK_A, TOK_B, TOK_C]);
    assert.equal(events.length, 2);
    assert.equal(events[0]?.fromSlot, 0);
    assert.equal(events[0]?.toSlot, 1);
    assert.equal(events[0]?.exhausted, true);
    assert.equal(events[1]?.fromSlot, 1);
    assert.equal(events[1]?.toSlot, 2);
    assert.equal(events[1]?.exhausted, false);

    // Next call stays sticky on slot 2
    assert.equal(pool.getActiveToken().token, TOK_C);

    // Wall-budget exhausted guard prevents rotation when remaining budget is within safety margin
    // and still invokes onAttemptError on the terminal failure!
    const budgetPool = new ProviderTokenPool([TOK_A, TOK_B], { provider: 'zai', clock: () => now });
    let budgetAttempts = 0;
    const recordedAttemptErrors: number[] = [];
    await assert.rejects(
      executeWithTokenFailover({
        pool: budgetPool,
        remainingWallBudgetMs: 1_500, // <= 2000ms default margin -> fail fast without rotating!
        onAttemptError: (_err, ctx) => recordedAttemptErrors.push(ctx.slot),
        executeAttempt: async () => {
          budgetAttempts += 1;
          throw Object.assign(new Error('payment required'), { code: 'LLM_HTTP_402', httpStatus: 402 });
        },
      }),
      /payment required/,
    );
    assert.equal(budgetAttempts, 1);
    assert.deepEqual(recordedAttemptErrors, [0]);
    assert.equal(budgetPool.activeSlot, 0);

    // Throwing onAttemptError must never mask the provider error or prevent failover
    const callbackThrowPool = new ProviderTokenPool([TOK_A, TOK_B], { provider: 'zai', clock: () => now });
    const cbRes = await executeWithTokenFailover({
      pool: callbackThrowPool,
      onAttemptError: () => { throw new Error('telemetry sink exploded'); },
      executeAttempt: async token => {
        if (token === TOK_A) {
          throw Object.assign(new Error('payment required'), { code: 'LLM_HTTP_402', httpStatus: 402 });
        }
        return 'recovered-despite-callback-throw';
      },
    });
    assert.equal(cbRes.value, 'recovered-despite-callback-throw');
    assert.equal(cbRes.slot, 1);
  });
});
