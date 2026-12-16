import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TASKPACK_PACKAGE_NAME } from '../src/index.js';

function findRepositoryRoot(startDir = dirname(fileURLToPath(import.meta.url))): string {
  let curr = resolve(startDir);
  while (curr !== dirname(curr)) {
    const pkg = join(curr, 'package.json');
    if (existsSync(pkg)) {
      try {
        const parsed = JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string };
        if (parsed.name === 'loopwright') return curr;
      } catch {
        // ignore parse errors
      }
    }
    curr = dirname(curr);
  }
  throw new Error('Could not locate loopwright repository root');
}

const REPO_ROOT = findRepositoryRoot();

test('@loopwright/taskpack scaffold exports package identity and isolated workspace boundaries', () => {
  assert.equal(TASKPACK_PACKAGE_NAME, '@loopwright/taskpack');

  const deps = JSON.parse(
    readFileSync(join(REPO_ROOT, 'packages', 'taskpack', 'package.json'), 'utf8'),
  ) as {
    dependencies?: Record<string, string>;
  };
  assert.equal(Object.hasOwn(deps.dependencies ?? {}, '@loopwright/github-app'), false);
  assert.equal(Object.hasOwn(deps.dependencies ?? {}, '@loopwright/cli'), false);

  const tsconfig = JSON.parse(
    readFileSync(join(REPO_ROOT, 'packages', 'taskpack', 'tsconfig.json'), 'utf8'),
  ) as {
    references?: Array<{ path?: string }>;
  };
  const refPaths = new Set((tsconfig.references ?? []).map(ref => ref.path));
  assert.equal(refPaths.has('../github-app'), false);
  assert.equal(refPaths.has('../cli'), false);
});
