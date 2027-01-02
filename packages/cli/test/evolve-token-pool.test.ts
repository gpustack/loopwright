import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { ProviderTokenPoolRegistry, SecretScrubber as CoreSecretScrubber } from '@loopwright/core';
import { parseEvolutionCampaignDocument, type CandidateEvaluationProposal } from '@loopwright/evolution';
import {
  SecretScrubber as TaskpackSecretScrubber,
  serializePrettyYaml,
  validateTaskpackV2Manifest,
} from '@loopwright/taskpack';
import { createCliEvolutionEvaluator } from '../src/evolve.js';

function initGitRepo(repoRoot: string): string {
  spawnSync('git', ['init', '-b', 'main'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.name', 'Loopwright Test'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['config', 'user.email', 'test@loopwright.invalid'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['add', '.'], { cwd: repoRoot, stdio: 'ignore' });
  spawnSync('git', ['commit', '-m', 'Initial commit'], { cwd: repoRoot, stdio: 'ignore' });
  return spawnSync('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, encoding: 'utf8' }).stdout.trim();
}

function sseToolCall(model: string, id: string, name: string, args: Record<string, unknown>): string {
  return [
    `data: ${JSON.stringify({
      id: `chatcmpl-${id}`,
      model,
      choices: [{
        index: 0,
        delta: {
          role: 'assistant',
          tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
        },
        finish_reason: null,
      }],
    })}`,
    '',
    `data: ${JSON.stringify({
      id: `chatcmpl-${id}`,
      model,
      choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }],
      usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
    })}`,
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');
}

function sseStop(model: string, text: string): string {
  return [
    `data: ${JSON.stringify({
      id: 'chatcmpl-final',
      model,
      choices: [{ index: 0, delta: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 40, completion_tokens: 10, total_tokens: 50 },
    })}`,
    '',
    'data: [DONE]',
    '',
    '',
  ].join('\n');
}

describe('evolve.ts campaign-persistent ProviderTokenPoolRegistry', () => {
  it('hot-rotates mid-generation on HTTP 402 and stays sticky on the healthy slot across subsequent generations', async () => {
    const base = await realpath(tmpdir());
    const holder = await mkdtemp(join(base, 'lw-evolve-token-pool-'));
    const tok0 = 'sk-evolve-exhausted-000000000000';
    const tok1 = 'sk-evolve-healthy---111111111111';
    const observedByGen: Record<string, string[]> = { 'ind-gen-0': [], 'ind-gen-1': [] };
    let currentGenId = 'ind-gen-0';
    const turnCountByGen: Record<string, number> = { 'ind-gen-0': 0, 'ind-gen-1': 0 };

    const prevModelsJson = process.env['LOOPWRIGHT_MODELS_JSON'];
    const prevPoolKey = process.env['EVOLVE_POOL_KEY'];

    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      req.resume();
      req.on('end', () => {
        const auth = typeof req.headers['authorization'] === 'string' ? req.headers['authorization'] : '';
        observedByGen[currentGenId]!.push(auth);
        if (auth === `Bearer ${tok0}`) {
          res.writeHead(402, { 'content-type': 'application/json' });
          res.end(JSON.stringify({ error: { code: 'insufficient_quota', message: 'Insufficient balance' } }));
          return;
        }
        if (auth === `Bearer ${tok1}`) {
          const turn = turnCountByGen[currentGenId]!;
          turnCountByGen[currentGenId] = turn + 1;
          res.writeHead(200, { 'content-type': 'text/event-stream' });
          if (turn === 0) {
            res.end(sseToolCall('mock-model', `call-${currentGenId}`, 'write', {
              path: 'src/kernel.txt',
              content: `// EVOLVE-BLOCK-START\nvalue=${currentGenId}\n// EVOLVE-BLOCK-END\n`,
            }));
          } else {
            res.end(sseStop('mock-model', JSON.stringify({
              version: 1,
              status: 'completed',
              checks: [],
              reason: `updated ${currentGenId}`,
            })));
          }
          return;
        }
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'unexpected token' } }));
      });
    });

    await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()));
    const port = (server.address() as { port: number }).port;

    try {
      const repoRoot = join(holder, 'repo');
      await mkdir(join(repoRoot, 'src'), { recursive: true });
      await mkdir(join(repoRoot, '.loopwright', 'checks'), { recursive: true });
      await writeFile(
        join(repoRoot, 'src', 'kernel.txt'),
        '// EVOLVE-BLOCK-START\nvalue=baseline\n// EVOLVE-BLOCK-END\n',
        'utf8',
      );
      await writeFile(
        join(repoRoot, '.loopwright', 'checks', 'verify.sh'),
        '#!/bin/sh\nset -eu\nprintf \'{"metrics":{"latency_us":12.5}}\' > "$LOOPWRIGHT_CHECK_OUT"\n',
        { mode: 0o755 },
      );

      const modelsJsonPath = join(holder, 'models.json');
      await writeFile(
        modelsJsonPath,
        JSON.stringify({
          providers: {
            'local-oai': {
              baseUrl: `http://127.0.0.1:${port}/v1`,
              api: 'openai-completions',
              apiKey: 'EVOLVE_POOL_KEY',
              models: [{ id: 'mock-model', contextWindow: 64_000, maxTokens: 4_096, reasoning: false }],
            },
          },
        }),
        'utf8',
      );

      const taskpackRaw = {
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'Taskpack',
        metadata: { name: 'evolve-token-pool' },
        spec: {
          goal: { candidate: 'Optimize kernel.txt', noChange: 'Verify' },
          scope: { writable: ['src/kernel.txt'], protected: [] },
          models: [{ provider: 'local-oai', id: 'mock-model', apiKeyEnv: 'EVOLVE_POOL_KEY' }],
          verification: {
            localChecks: [
              {
                id: 'verify-cmd',
                implementation: 'command.v1',
                parameters: { script: '.loopwright/checks/verify.sh', timeoutSeconds: 20 },
              },
            ],
            externalGates: [],
          },
        },
      };
      const taskpackPath = join(repoRoot, '.loopwright', 'taskpack.yaml');
      await writeFile(taskpackPath, serializePrettyYaml(taskpackRaw), 'utf8');
      const taskpackManifest = validateTaskpackV2Manifest(taskpackRaw);
      const baseRevision = initGitRepo(repoRoot);
      const campaignManifest = parseEvolutionCampaignDocument({
        apiVersion: 'loopwright.dev/v1alpha1',
        kind: 'EvolutionCampaign',
        metadata: { name: 'evolve-token-pool-camp' },
        spec: {
          taskpack: '.loopwright/taskpack.yaml',
          evaluationMode: 'host-execution',
          population: {
            islands: 1,
            migrationIntervalGenerations: 2,
            maxMigrationElites: 1,
            nicheAxes: [{ id: 'latency_us', kind: 'numeric_bins', edges: [0, 50] }],
          },
          sampling: {
            noveltyDecayLambda: 0.5,
            mutationWeights: { diff_tune: 1, full_rewrite: 0, crossover: 0 },
            maxCrossoversPerPrompt: 0,
          },
          objectives: [{ metric: 'latency_us', direction: 'minimize' }],
          budgets: { maxGenerations: 2, maxEvaluations: 4, maxConcurrentEvaluations: 1 },
        },
      });
      const campaignRoot = join(holder, 'campaign');
      await mkdir(campaignRoot, { recursive: true, mode: 0o700 });

      process.env['LOOPWRIGHT_MODELS_JSON'] = modelsJsonPath;
      process.env['EVOLVE_POOL_KEY'] = `${tok0},${tok1}`;

      const coreScrubber = new CoreSecretScrubber();
      const taskpackScrubber = new TaskpackSecretScrubber();
      const tokenPoolRegistry = new ProviderTokenPoolRegistry({ scrubber: taskpackScrubber });
      const evaluator = createCliEvolutionEvaluator({
        repositoryRoot: repoRoot,
        coreScrubber,
        taskpackScrubber,
        tokenPoolRegistry,
      });

      const makeProposal = async (individualId: string): Promise<CandidateEvaluationProposal> => {
        const childRunDir = join(holder, 'runs', individualId);
        await mkdir(childRunDir, { recursive: true, mode: 0o700 });
        await chmod(childRunDir, 0o700);
        return {
          campaignId: 'camp-token-pool',
          campaignRoot,
          individualId,
          islandId: 0,
          generation: individualId === 'ind-gen-0' ? 0 : 1,
          stagePhase: 'single-target',
          bucketId: null,
          heldOutWorkloadId: 'default',
          modelId: 'local-oai/mock-model',
          trackId: 'default',
          mutationKind: 'diff_tune',
          teamConfigId: 'default',
          parents: [],
          stagedParentFiles: [],
          childRunDir,
          baseRevision,
          manifest: campaignManifest,
          taskpack: taskpackManifest,
        };
      };

      // Generation 0 hits 402 on tok0 -> hot-rotates to tok1 and succeeds
      currentGenId = 'ind-gen-0';
      const gen0 = await evaluator(await makeProposal('ind-gen-0'));
      assert.equal(gen0.status, 'passed', `gen0 failed: ${gen0.failureReason ?? 'unknown'}`);
      assert.deepEqual(observedByGen['ind-gen-0'], [`Bearer ${tok0}`, `Bearer ${tok1}`, `Bearer ${tok1}`]);

      // Generation 1 starts directly on sticky tok1 without ever retrying exhausted tok0!
      currentGenId = 'ind-gen-1';
      const gen1 = await evaluator(await makeProposal('ind-gen-1'));
      assert.equal(gen1.status, 'passed', `gen1 failed: ${gen1.failureReason ?? 'unknown'}`);
      assert.deepEqual(observedByGen['ind-gen-1'], [`Bearer ${tok1}`, `Bearer ${tok1}`]);

      // Both tokens registered into both scrubbers
      for (const secret of [tok0, tok1]) {
        assert.equal(coreScrubber.containsSecret(secret), true);
        assert.equal(taskpackScrubber.containsSecret(secret), true);
      }
    } finally {
      if (prevModelsJson === undefined) delete process.env['LOOPWRIGHT_MODELS_JSON'];
      else process.env['LOOPWRIGHT_MODELS_JSON'] = prevModelsJson;
      if (prevPoolKey === undefined) delete process.env['EVOLVE_POOL_KEY'];
      else process.env['EVOLVE_POOL_KEY'] = prevPoolKey;
      server.closeAllConnections();
      await new Promise<void>(resolveClose => server.close(() => resolveClose()));
      await rm(holder, { recursive: true, force: true });
    }
  });
});
