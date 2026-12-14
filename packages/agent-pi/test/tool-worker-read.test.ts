import assert from 'node:assert/strict';
import { link, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest } from '../src/boundary.js';
import { PiFailure } from '../src/errors.js';
import { executeOwnedRead, type OwnedReadInput } from '../src/tool-worker.js';

const CONTENT = 'line one\nline two\nline three\n';

async function createWorkspace(): Promise<{ root: string; meta: OwnedReadInput; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'loopwright-read-domain-'));
  await writeFile(join(root, 'proposal.json'), CONTENT);
  const bytes = Buffer.from(CONTENT);
  const meta: OwnedReadInput = {
    path: 'proposal.json',
    fileDigest: digest(bytes).hex,
    fileBytes: bytes.byteLength,
    resultBytes: 1_000_000,
  };
  return { root, meta, cleanup: () => rm(root, { recursive: true, force: true }) };
}

function refusal(code: string): (error: unknown) => boolean {
  return error => {
    assert.ok(error instanceof PiFailure, `expected PiFailure refusal, got: ${String(error)}`);
    assert.equal(error.detail.code, code);
    return true;
  };
}

test('in-range offset read returns the file content', async () => {
  const { root, meta, cleanup } = await createWorkspace();
  try {
    const result = await executeOwnedRead(meta, { offset: 1 }, new AbortController().signal, root);
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.content, [{ type: 'text', text: CONTENT }]);
  } finally {
    await cleanup();
  }
});

test('offset past end of file returns a soft error carrying the original message', async () => {
  const { root, meta, cleanup } = await createWorkspace();
  try {
    const result = await executeOwnedRead(meta, { offset: 300 }, new AbortController().signal, root);
    assert.equal(result.isError, true);
    assert.equal(result.details, null);
    assert.deepEqual(result.content, [{ type: 'text', text: 'Offset 300 is beyond end of file (4 lines total)' }]);
  } finally {
    await cleanup();
  }
});

test('traversal, .git, and malformed paths refuse TOOL_DENIED before the read runs', async () => {
  const { root, meta, cleanup } = await createWorkspace();
  try {
    for (const path of ['../outside.json', 'sub/../../outside.json', '.git/config', '.GIT/config', '/etc/passwd', 'a//b', 'a/./b']) {
      await assert.rejects(executeOwnedRead({ ...meta, path }, { offset: 1 }, new AbortController().signal, root), refusal('TOOL_DENIED'));
    }
    await assert.rejects(executeOwnedRead({ ...meta, path: null }, { offset: 1 }, new AbortController().signal, root), refusal('TOOL_DENIED'));
  } finally {
    await cleanup();
  }
});

test('digest mismatch still refuses RECOVERY_REQUIRED instead of a soft error', async () => {
  const { root, meta, cleanup } = await createWorkspace();
  try {
    const tampered: OwnedReadInput = { ...meta, fileDigest: digest(Buffer.from('tampered')).hex };
    await assert.rejects(executeOwnedRead(tampered, { offset: 1 }, new AbortController().signal, root), refusal('RECOVERY_REQUIRED'));
  } finally {
    await cleanup();
  }
});

test('a vanished target refuses RECOVERY_REQUIRED as state drift, not a soft error', async () => {
  const { root, meta, cleanup } = await createWorkspace();
  try {
    await rm(join(root, 'proposal.json'));
    await assert.rejects(executeOwnedRead(meta, { offset: 1 }, new AbortController().signal, root), refusal('RECOVERY_REQUIRED'));
  } finally {
    await cleanup();
  }
});

test('non-UTF-8 content refuses RECOVERY_REQUIRED instead of a soft error', async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'loopwright-read-domain-'));
  try {
    const bytes = Buffer.from([0xff, 0xfe, 0x00, 0x81]);
    await writeFile(join(root, 'blob.bin'), bytes);
    const meta: OwnedReadInput = {
      path: 'blob.bin',
      fileDigest: digest(bytes).hex,
      fileBytes: bytes.byteLength,
      resultBytes: 1_000_000,
    };
    await assert.rejects(executeOwnedRead(meta, { offset: 1 }, new AbortController().signal, root), refusal('RECOVERY_REQUIRED'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an aborted read rethrows instead of returning a soft error', async () => {
  const { root, meta, cleanup } = await createWorkspace();
  try {
    const cancel = new AbortController();
    cancel.abort();
    await assert.rejects(
      executeOwnedRead(meta, { offset: 1 }, cancel.signal, root),
      error => {
        assert.ok(error instanceof Error);
        assert.equal(error.message, 'Operation aborted');
        return true;
      },
    );
  } finally {
    await cleanup();
  }
});

test('trailing slash on candidateRoot resolves cleanly while symlink, hardlink, and oversize targets refuse TOOL_DENIED', async () => {
  const { root, meta, cleanup } = await createWorkspace();
  try {
    const ok = await executeOwnedRead(meta, { offset: 1 }, new AbortController().signal, root + '/');
    assert.equal(ok.isError, undefined);
    assert.deepEqual(ok.content, [{ type: 'text', text: CONTENT }]);

    await symlink(join(root, 'proposal.json'), join(root, 'link.json'));
    await assert.rejects(
      executeOwnedRead({ ...meta, path: 'link.json' }, { offset: 1 }, new AbortController().signal, root),
      refusal('TOOL_DENIED'),
    );

    await link(join(root, 'proposal.json'), join(root, 'hardlink.json'));
    await assert.rejects(
      executeOwnedRead({ ...meta, path: 'hardlink.json' }, { offset: 1 }, new AbortController().signal, root),
      refusal('TOOL_DENIED'),
    );
    await rm(join(root, 'hardlink.json'));

    await assert.rejects(
      executeOwnedRead({ ...meta, fileBytes: Buffer.byteLength(CONTENT) - 1 }, { offset: 1 }, new AbortController().signal, root),
      refusal('TOOL_DENIED'),
    );
  } finally {
    await cleanup();
  }
});
