import { parseDocument, isAlias, isMap, isSeq, isScalar, Lexer, CST } from 'yaml';
import { refuse } from './errors.js';
import type { Json } from './schema.js';
export const DOCUMENT_BYTES = 1048576;
function normalizeZero(input: Json): Json {
  if (typeof input === 'number') return Object.is(input, -0) ? 0 : input;
  if (input === null || typeof input !== 'object') return input;
  if (Array.isArray(input)) return input.map(item => normalizeZero(item as Json));
  const out: Record<string, Json> = {};
  for (const key of Object.keys(input)) {
    Object.defineProperty(out, key, {
      value: normalizeZero((input as Record<string, Json>)[key]!),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}
/** Lex before JSON.parse so duplicate names and hostile nesting cannot disappear during conversion. */
function json(source: string, collectionLimit = 128, nodeLimit = 8192, stringLimit = 16384, allowPrivateFloats = false): Json {
  let offset = 0, nodes = 0;
  const space = () => { while (/[\t\n\r ]/.test(source[offset] ?? '') && offset < source.length) offset++; };
  const string = (): string => {
    const start = offset++;
    while (offset < source.length) {
      const char = source[offset++];
      if (char === '\\') { offset++; continue; }
      if (char === '"') {
        let value: unknown; try { value = JSON.parse(source.slice(start, offset)); } catch { refuse('CONFIG_SYNTAX'); }
        if (typeof value !== 'string' || value.length > stringLimit) refuse('CONFIG_LIMIT'); return value;
      }
    }
    refuse('CONFIG_SYNTAX');
  };
  const value = (depth: number): void => {
    if (++nodes > nodeLimit || depth > 32) refuse('CONFIG_LIMIT'); space();
    const char = source[offset];
    if (char === '"') { string(); return; }
    if (char === '{' || char === '[') {
      offset++; space(); const close = char === '{' ? '}' : ']', names = new Set<string>(); let count = 0;
      if (source[offset] === close) { offset++; return; }
      while (true) {
        if (++count > collectionLimit) refuse('CONFIG_LIMIT'); space();
        if (char === '{') {
          if (source[offset] !== '"') refuse('CONFIG_SYNTAX'); const name = string();
          if (names.has(name)) refuse('CONFIG_DUPLICATE_KEY'); names.add(name); space(); if (source[offset++] !== ':') refuse('CONFIG_SYNTAX');
        }
        value(depth + 1); space(); const delimiter = source[offset++];
        if (delimiter === close) return; if (delimiter !== ',') refuse('CONFIG_SYNTAX');
      }
    }
    const literal = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(source.slice(offset));
    if (!literal) refuse('CONFIG_SYNTAX'); offset += literal[0].length;
    if (!['true', 'false', 'null'].includes(literal[0])) {
      const number = Number(literal[0]);
      if (!Number.isFinite(number)) refuse('CONFIG_LIMIT');
      if (!allowPrivateFloats && (Math.abs(number) > Number.MAX_SAFE_INTEGER || Object.is(number, -0))) refuse('CONFIG_LIMIT');
    }
  };
  value(1); space(); if (offset !== source.length) refuse('CONFIG_SYNTAX');
  try {
    const parsed = JSON.parse(source) as Json;
    return allowPrivateFloats ? normalizeZero(parsed) : parsed;
  } catch { refuse('CONFIG_SYNTAX'); }
}
function yaml(source: string, collectionLimit = 128): Json {
  let flow = 0, tokens = 0, scalar = false, inlineSequence = 0;
  for (const token of new Lexer().lex(source)) {
    if (scalar) { scalar = false; continue; }
    const kind = CST.tokenType(token);
    if (kind === 'scalar') scalar = true;
    if (kind === 'newline') inlineSequence = 0;
    if (kind === 'seq-item-ind' && ++inlineSequence > 32) refuse('CONFIG_LIMIT');
    if (kind === 'flow-map-start' || kind === 'flow-seq-start') { if (++flow > 32) refuse('CONFIG_LIMIT'); }
    if (kind === 'flow-map-end' || kind === 'flow-seq-end') flow--;
    if (!['space', 'newline', 'comment'].includes(kind ?? '') && ++tokens > 65536) refuse('CONFIG_LIMIT');
  }
  const document = parseDocument(source, { version: '1.2', schema: 'core', uniqueKeys: true, merge: false, strict: true, customTags: [] });
  if (document.errors.length) refuse(document.errors.some(error => error.code === 'DUPLICATE_KEY') ? 'CONFIG_DUPLICATE_KEY' : 'CONFIG_SYNTAX');
  const nodeLimit = Math.max(8192, collectionLimit * 16);
  let nodes = 0;
  function visit(node: unknown, depth: number): void {
    if (++nodes > nodeLimit || depth > 32) refuse('CONFIG_LIMIT');
    if (node === null) return;
    if (isAlias(node) || !node || typeof node !== 'object' || 'tag' in node && node.tag !== undefined || 'anchor' in node && node.anchor !== undefined) refuse('CONFIG_SYNTAX');
    if (isMap(node)) {
      if (node.items.length > collectionLimit) refuse('CONFIG_LIMIT');
      for (const pair of node.items) { if (!isScalar(pair.key) || typeof pair.key.value !== 'string' || pair.key.value === '<<' || pair.key.value.length > 16384) refuse('CONFIG_SYNTAX'); visit(pair.key, depth + 1); visit(pair.value, depth + 1); }
    } else if (isSeq(node)) { if (node.items.length > collectionLimit) refuse('CONFIG_LIMIT'); for (const child of node.items) visit(child, depth + 1); }
    else {
      if (!isScalar(node) || node.value !== null && !['string', 'boolean', 'number'].includes(typeof node.value)) refuse('CONFIG_SYNTAX');
      if (typeof node.value === 'string' && node.value.length > 16384 || typeof node.value === 'number' && (!Number.isFinite(node.value) || Math.abs(node.value) > Number.MAX_SAFE_INTEGER || Object.is(node.value, -0))) refuse('CONFIG_LIMIT');
    }
  }
  visit(document.contents, 1); return document.toJS({ maxAliasCount: 0 }) as Json;
}
export function parseDocumentBytes(bytes: Uint8Array, format: 'json' | 'yaml', collectionLimit = 128): Json {
  if (bytes.byteLength > DOCUMENT_BYTES || !Number.isSafeInteger(collectionLimit) || collectionLimit < 1 || collectionLimit > 65_536) refuse('CONFIG_LIMIT');
  let source: string; try { source = new TextDecoder('utf-8', { fatal: true }).decode(bytes); } catch { refuse('CONFIG_SYNTAX'); }
  return format === 'json' ? json(source, collectionLimit, Math.max(8192, collectionLimit * 16)) : yaml(source, collectionLimit);
}
/** Private immutable records have their own explicit collection bound; authoring config keeps the default 128. */
export function parsePrivateJson(bytes: Uint8Array, maximum: number, collectionLimit = 256): Json {
  if (bytes.byteLength > maximum || maximum > 100_663_296 || collectionLimit > 65_536) refuse('ARTIFACT_INVALID', '', 'recovery');
  const stringLimit = Math.min(44_739_248, Math.max(1_048_576, maximum));
  const nodeLimit = Math.max(262_144, collectionLimit * 24);
  try { return json(new TextDecoder('utf-8', { fatal: true }).decode(bytes), collectionLimit, nodeLimit, stringLimit, true); }
  catch { refuse('ARTIFACT_INVALID', '', 'recovery'); }
}
