import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { canonical } from './boundary.js';

export const MAX_EXTRACT_INPUT_BYTES = 2_097_152; // 2 MiB
export const MAX_CANONICAL_TOKENS = 64;
export const MAX_CANONICAL_TOKEN_BYTES = 256;
export const MAX_RENDERED_TEXT_BYTES = 65_536;
export const DEFAULT_REGEX_WORKER_TIMEOUT_MS = 250;
export const MAX_REGEX_WORKER_TIMEOUT_MS = 2_000;
const MAX_REGEX_PATTERN_LENGTH = 512;
const MAX_REGEX_AST_DEPTH = 8;
const MAX_REGEX_AST_NODES = 256;
const MAX_REGEX_REPEAT_BOUND = 64;
const MAX_REGEX_MATCHES = 1_024;
const MAX_REGEX_MATCH_CHARS = 1_024;
const MAX_COLSPAN = 32;
const MAX_RSS_ITEMS = 256;

export type SupportedDocumentCharset = 'utf-8' | 'gbk' | 'gb2312';
export type TableColumnSelector = string | number;

export type ExtractSpec =
  | { readonly mode: 'raw' }
  | {
      readonly mode: 'section';
      readonly heading: string;
      readonly includeSubheadings?: boolean | undefined;
    }
  | {
      readonly mode: 'markdown-table';
      readonly afterHeading?: string | undefined;
      readonly headerContains?: readonly string[] | undefined;
      readonly columns?: readonly TableColumnSelector[] | undefined;
    }
  | { readonly mode: 'html-text' }
  | {
      readonly mode: 'html-table';
      readonly afterHeading?: string | undefined;
      readonly headerContains?: readonly string[] | undefined;
      readonly columns?: readonly TableColumnSelector[] | undefined;
    }
  | {
      readonly mode: 'regex-all';
      readonly pattern: string;
      readonly flags?: string | undefined;
      readonly group?: number | undefined;
      readonly timeoutMs?: number | undefined;
    }
  | { readonly mode: 'rss-atom' };

export interface CanonicalExtractResult {
  readonly mode: ExtractSpec['mode'];
  readonly charset: SupportedDocumentCharset;
  /** Bounded, sorted, deduplicated token set (`<= 64` items, `<= 256` UTF-8 bytes/item). */
  readonly tokens: readonly string[];
  /** Number of unique normalized items dropped after the 64-item cap (`0` when `<= 64`). */
  readonly truncatedTokenCount: number;
  /** Full SHA-256 fingerprint (`sha256:<64hex>`) bound to the full deduplicated sorted token list. */
  readonly canonicalSha256: `sha256:${string}`;
  /** Bounded human-readable extracted text (`<= 65_536` UTF-8 bytes). */
  readonly renderedText: string;
}

export type HtmlExtractErrorCode =
  | 'EXTRACT_INPUT_TOO_LARGE'
  | 'EXTRACT_CHARSET_UNSUPPORTED'
  | 'EXTRACT_CHARSET_INVALID_BYTES'
  | 'EXTRACT_SPEC_INVALID'
  | 'EXTRACT_NO_MATCH'
  | 'EXTRACT_INVALID_FORMAT'
  | 'EXTRACT_REGEX_UNSAFE'
  | 'EXTRACT_REGEX_TIMEOUT';

export class HtmlExtractError extends Error {
  readonly code: HtmlExtractErrorCode;

  constructor(code: HtmlExtractErrorCode, message: string) {
    super(message);
    this.name = 'HtmlExtractError';
    this.code = code;
  }
}

const RAWTEXT_NOISE_TAGS: ReadonlySet<string> = new Set(['script', 'style']);
const NESTABLE_NOISE_TAGS: ReadonlySet<string> = new Set(['noscript', 'svg', 'nav', 'footer']);
const VOLATILE_ATTR_EXACT: ReadonlySet<string> = new Set([
  'id',
  'class',
  'style',
  'nonce',
  'integrity',
  'crossorigin',
  'ping',
]);
const BLOCK_TEXT_TAGS: ReadonlySet<string> = new Set([
  'p', 'div', 'tr', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'br', 'section', 'article', 'main', 'header', 'blockquote', 'pre', 'hr',
]);

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ndash: '\u2013',
  mdash: '\u2014',
  hellip: '\u2026',
  copy: '\u00a9',
  reg: '\u00ae',
  trade: '\u2122',
  times: '\u00d7',
  divide: '\u00f7',
  middot: '\u00b7',
  bull: '\u2022',
  lsquo: '\u2018',
  rsquo: '\u2019',
  ldquo: '\u201c',
  rdquo: '\u201d',
  laquo: '\u00ab',
  raquo: '\u00bb',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
});

function isVolatileAttr(attrNameLower: string): boolean {
  return (
    VOLATILE_ATTR_EXACT.has(attrNameLower)
    || attrNameLower.startsWith('data-')
    || attrNameLower.startsWith('aria-')
    || attrNameLower.startsWith('on')
    || attrNameLower.startsWith('js')
    || attrNameLower.startsWith('spm-')
    || attrNameLower.startsWith('v-')
  );
}

function normalizeCharsetLabel(rawLabel: string | undefined): SupportedDocumentCharset {
  const label = (rawLabel ?? '').trim().toLowerCase();
  if (label === '' || label === 'utf-8' || label === 'utf8') return 'utf-8';
  if (label === 'gbk') return 'gbk';
  if (
    label === 'gb2312'
    || label === 'gb_2312'
    || label === 'gb_2312-80'
    || label === 'csgb2312'
  ) {
    return 'gb2312';
  }
  throw new HtmlExtractError(
    'EXTRACT_CHARSET_UNSUPPORTED',
    `unsupported document charset "${rawLabel}"`,
  );
}

function stripCommentsLinear(text: string): string {
  let out = '';
  let i = 0;
  while (i < text.length) {
    const start = text.indexOf('<!--', i);
    if (start < 0) {
      out += text.slice(i);
      break;
    }
    out += text.slice(i, start);
    const end = text.indexOf('-->', start + 4);
    if (end < 0) break;
    i = end + 3;
  }
  return out;
}

function extractCharsetFromHeader(contentTypeHeader: string | null | undefined): string | undefined {
  if (typeof contentTypeHeader !== 'string' || contentTypeHeader.length === 0) return undefined;
  const match = /;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;,]+))/i.exec(contentTypeHeader);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

function sniffCharsetFromMeta(bytes: Uint8Array): string | undefined {
  const prefix = new TextDecoder('latin1').decode(bytes.subarray(0, 4_096));
  const clean = stripCommentsLinear(prefix);

  const xmlMatch = /^\s*<\?xml\b[^>]*?\bencoding\s*=\s*["']([^"']+)["']/i.exec(clean);
  if (xmlMatch?.[1] !== undefined) return xmlMatch[1];

  const metaCharset = /<meta\b[^>]*?\bcharset\s*=\s*["']?\s*([A-Za-z0-9._-]+)\s*["']?/i.exec(clean);
  if (metaCharset?.[1] !== undefined) return metaCharset[1];

  const metaRegex = /<meta\b[^>]*>/gi;
  let tagMatch: RegExpExecArray | null;
  while ((tagMatch = metaRegex.exec(clean)) !== null) {
    const tag = tagMatch[0];
    if (!/\bhttp-equiv\s*=\s*(?:"content-type"|'content-type'|content-type)(?=[\s/>])/i.test(tag)) {
      continue;
    }
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    const contentValue = contentMatch?.[1] ?? contentMatch?.[2] ?? contentMatch?.[3];
    if (contentValue === undefined) continue;
    const cs = /charset\s*=\s*([^\s;,]+)/i.exec(contentValue);
    if (cs?.[1] !== undefined) return cs[1];
  }
  return undefined;
}

export function decodeDocumentBytes(
  rawBytes: Uint8Array,
  contentTypeHeader?: string | null,
  options?: { readonly maxBytes?: number | undefined },
): { readonly text: string; readonly charset: SupportedDocumentCharset } {
  const maxBytes = options?.maxBytes ?? MAX_EXTRACT_INPUT_BYTES;
  if (!(rawBytes instanceof Uint8Array)) {
    throw new HtmlExtractError('EXTRACT_SPEC_INVALID', 'rawBytes must be a Uint8Array');
  }
  if (rawBytes.byteLength > maxBytes) {
    throw new HtmlExtractError(
      'EXTRACT_INPUT_TOO_LARGE',
      `document size ${rawBytes.byteLength} exceeds maxBytes=${maxBytes}`,
    );
  }

  let offset = 0;
  let bomCharset: SupportedDocumentCharset | undefined;
  if (
    rawBytes.byteLength >= 4
    && rawBytes[0] === 0x00
    && rawBytes[1] === 0x00
    && rawBytes[2] === 0xfe
    && rawBytes[3] === 0xff
  ) {
    throw new HtmlExtractError('EXTRACT_CHARSET_UNSUPPORTED', 'UTF-32 BOM is not supported');
  }
  if (
    rawBytes.byteLength >= 2
    && ((rawBytes[0] === 0xfe && rawBytes[1] === 0xff)
      || (rawBytes[0] === 0xff && rawBytes[1] === 0xfe))
  ) {
    throw new HtmlExtractError('EXTRACT_CHARSET_UNSUPPORTED', 'UTF-16 BOM is not supported');
  }
  if (
    rawBytes.byteLength >= 3
    && rawBytes[0] === 0xef
    && rawBytes[1] === 0xbb
    && rawBytes[2] === 0xbf
  ) {
    bomCharset = 'utf-8';
    offset = 3;
  }

  const headerLabel = extractCharsetFromHeader(contentTypeHeader);
  const declaredCharset = headerLabel !== undefined
    ? normalizeCharsetLabel(headerLabel)
    : bomCharset !== undefined
      ? bomCharset
      : normalizeCharsetLabel(sniffCharsetFromMeta(rawBytes));

  if (bomCharset !== undefined && headerLabel !== undefined && declaredCharset !== bomCharset) {
    throw new HtmlExtractError(
      'EXTRACT_CHARSET_UNSUPPORTED',
      `charset mismatch between UTF-8 BOM and declared header charset "${headerLabel}"`,
    );
  }

  let decoded: string;
  try {
    decoded = new TextDecoder(declaredCharset, { fatal: true }).decode(rawBytes.subarray(offset));
  } catch {
    throw new HtmlExtractError(
      'EXTRACT_CHARSET_INVALID_BYTES',
      `document bytes are invalid for charset "${declaredCharset}"`,
    );
  }
  return Object.freeze({
    text: decoded.replace(/\r\n?/g, '\n'),
    charset: declaredCharset,
  });
}

interface TagScanCache {
  failCount: number;
  lastGt: number;
  dead: Uint8Array | null;
}

function createTagScanCache(): TagScanCache {
  return { failCount: 0, lastGt: -2, dead: null };
}

function findTagEnd(html: string, start: number, cache?: TagScanCache): number {
  if (cache !== undefined && cache.lastGt !== -2 && start > cache.lastGt) {
    return -1;
  }
  const dead = cache !== undefined && cache.failCount >= 1
    ? (cache.dead ??= new Uint8Array(html.length))
    : null;
  let quote: '"' | "'" | null = null;
  let stopIdx = html.length;
  for (let i = start; i < html.length; i += 1) {
    if (dead !== null) {
      const bit = quote === null ? 1 : quote === '"' ? 2 : 4;
      if ((dead[i]! & bit) !== 0) {
        stopIdx = i;
        break;
      }
    }
    const ch = html[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '>') {
      return i;
    }
  }
  if (cache !== undefined) {
    if (cache.lastGt === -2) {
      cache.lastGt = html.lastIndexOf('>');
    }
    cache.failCount += 1;
    if (dead !== null) {
      let q: '"' | "'" | null = null;
      for (let i = start; i < stopIdx; i += 1) {
        const bit = q === null ? 1 : q === '"' ? 2 : 4;
        dead[i] = dead[i]! | bit;
        const ch = html[i]!;
        if (q !== null) {
          if (ch === q) q = null;
        } else if (ch === '"' || ch === "'") {
          q = ch;
        }
      }
    }
  }
  return -1;
}

function isTagNameChar(ch: string): boolean {
  return (
    (ch >= 'a' && ch <= 'z')
    || (ch >= 'A' && ch <= 'Z')
    || (ch >= '0' && ch <= '9')
    || ch === '-'
    || ch === ':'
  );
}

interface ParsedTag {
  readonly isClosing: boolean;
  readonly selfClosing: boolean;
  readonly name: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly endIndex: number;
}

function parseTagAt(html: string, start: number, cache?: TagScanCache): ParsedTag | null {
  if (html[start] !== '<') return null;
  let pos = start + 1;
  let isClosing = false;
  if (html[pos] === '/') {
    isClosing = true;
    pos += 1;
  }
  const nameStart = pos;
  while (pos < html.length && isTagNameChar(html[pos]!)) pos += 1;
  if (pos === nameStart) return null;
  const name = html.slice(nameStart, pos).toLowerCase();
  const tagEnd = findTagEnd(html, pos, cache);
  if (tagEnd < 0) return null;

  const rawInner = html.slice(pos, tagEnd);
  let selfClosing = false;
  const trimmedInner = rawInner.trimEnd();
  if (!isClosing && trimmedInner.endsWith('/')) {
    selfClosing = true;
  }

  const attrs = new Map<string, string>();
  if (!isClosing) {
    let ai = 0;
    const limit = selfClosing ? rawInner.lastIndexOf('/') : rawInner.length;
    while (ai < limit) {
      while (ai < limit && /\s/.test(rawInner[ai]!)) ai += 1;
      if (ai >= limit) break;
      const keyStart = ai;
      while (ai < limit && !/[\s=/>]/.test(rawInner[ai]!)) ai += 1;
      if (ai === keyStart) {
        ai += 1;
        continue;
      }
      const key = rawInner.slice(keyStart, ai).toLowerCase();
      while (ai < limit && /\s/.test(rawInner[ai]!)) ai += 1;
      let val = '';
      if (ai < limit && rawInner[ai] === '=') {
        ai += 1;
        while (ai < limit && /\s/.test(rawInner[ai]!)) ai += 1;
        if (ai < limit && (rawInner[ai] === '"' || rawInner[ai] === "'")) {
          const q = rawInner[ai]!;
          ai += 1;
          const valStart = ai;
          while (ai < limit && rawInner[ai] !== q) ai += 1;
          val = rawInner.slice(valStart, ai);
          if (ai < limit) ai += 1;
        } else {
          const valStart = ai;
          while (ai < limit && !/[\s>]/.test(rawInner[ai]!)) ai += 1;
          val = rawInner.slice(valStart, ai);
        }
      }
      if (!attrs.has(key)) attrs.set(key, val);
    }
  }

  return { isClosing, selfClosing, name, attrs, endIndex: tagEnd + 1 };
}

function skipRawtextNoiseElement(
  html: string,
  afterOpenTag: number,
  tagName: string,
  cache?: TagScanCache,
): number {
  let search = afterOpenTag;
  while (search < html.length) {
    const idx = html.indexOf('</', search);
    if (idx < 0) return html.length;
    const afterName = idx + 2 + tagName.length;
    if (
      afterName <= html.length
      && html.slice(idx + 2, afterName).toLowerCase() === tagName
    ) {
      const ch = html[afterName] ?? '';
      if (ch === '>' || ch === '/' || /\s/.test(ch)) {
        const end = findTagEnd(html, afterName, cache);
        return end < 0 ? html.length : end + 1;
      }
    }
    search = idx + 2;
  }
  return html.length;
}

function skipNestableNoiseElement(
  html: string,
  afterOpenTag: number,
  tagName: string,
  cache?: TagScanCache,
): number {
  let depth = 1;
  let i = afterOpenTag;
  while (i < html.length && depth > 0) {
    const lt = html.indexOf('<', i);
    if (lt < 0) return html.length;
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    const parsed = parseTagAt(html, lt, cache);
    if (parsed === null) {
      i = lt + 1;
      continue;
    }
    if (parsed.name === tagName) {
      if (parsed.isClosing) {
        depth -= 1;
      } else if (!parsed.selfClosing) {
        depth += 1;
      }
    }
    i = parsed.endIndex;
  }
  return i;
}

function escapeHtmlAttrValue(value: string): string {
  return value.replaceAll('"', '&quot;');
}

export function sanitizeHtml(html: string): string {
  const parts: string[] = [];
  const cache = createTagScanCache();
  let i = 0;
  while (i < html.length) {
    const lt = html.indexOf('<', i);
    if (lt < 0) {
      parts.push(html.slice(i));
      break;
    }
    if (lt > i) {
      parts.push(html.slice(i, lt));
    }
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4);
      i = end < 0 ? html.length : end + 3;
      continue;
    }
    if (html.startsWith('<!', lt) || html.startsWith('<?', lt)) {
      const end = findTagEnd(html, lt + 2, cache);
      i = end < 0 ? html.length : end + 1;
      continue;
    }
    const tag = parseTagAt(html, lt, cache);
    if (tag === null) {
      parts.push('<');
      i = lt + 1;
      continue;
    }
    if (!tag.isClosing && RAWTEXT_NOISE_TAGS.has(tag.name)) {
      i = skipRawtextNoiseElement(html, tag.endIndex, tag.name, cache);
      continue;
    }
    if (!tag.isClosing && NESTABLE_NOISE_TAGS.has(tag.name)) {
      i = tag.selfClosing ? tag.endIndex : skipNestableNoiseElement(html, tag.endIndex, tag.name, cache);
      continue;
    }
    if (tag.isClosing && (RAWTEXT_NOISE_TAGS.has(tag.name) || NESTABLE_NOISE_TAGS.has(tag.name))) {
      i = tag.endIndex;
      continue;
    }
    if (tag.isClosing) {
      parts.push(`</${tag.name}>`);
    } else {
      const safeAttrs: string[] = [];
      const sortedNames = [...tag.attrs.keys()].sort();
      for (const name of sortedNames) {
        if (isVolatileAttr(name)) continue;
        const val = (tag.attrs.get(name) ?? '').replace(/[\s\u00a0]+/g, ' ').trim();
        safeAttrs.push(`${name}="${escapeHtmlAttrValue(val)}"`);
      }
      const attrStr = safeAttrs.length > 0 ? ` ${safeAttrs.join(' ')}` : '';
      parts.push(tag.selfClosing ? `<${tag.name}${attrStr}/>` : `<${tag.name}${attrStr}>`);
    }
    i = tag.endIndex;
  }
  return parts.join('');
}

export function decodeHtmlEntities(raw: string): string {
  return raw.replace(
    /&(?:#x([0-9a-fA-F]{1,6})|#([0-9]{1,7})|([a-zA-Z][a-zA-Z0-9]{1,15}));/g,
    (match, hex: string | undefined, dec: string | undefined, named: string | undefined) => {
      if (hex !== undefined || dec !== undefined) {
        const cp = hex !== undefined ? Number.parseInt(hex, 16) : Number.parseInt(dec!, 10);
        if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
          return '\ufffd';
        }
        if (cp === 0xa0) return ' ';
        return String.fromCodePoint(cp);
      }
      if (named !== undefined) {
        const resolved = Object.hasOwn(NAMED_ENTITIES, named.toLowerCase())
          ? NAMED_ENTITIES[named.toLowerCase()]
          : undefined;
        if (resolved !== undefined) return resolved;
      }
      return match;
    },
  );
}

function collapseWhitespace(text: string): string {
  return text.replace(/[\s\u00a0]+/g, ' ').trim();
}

function htmlFragmentToPlainText(fragment: string, preserveBlocks: boolean): string {
  const parts: string[] = [];
  const cache = createTagScanCache();
  let i = 0;
  while (i < fragment.length) {
    const lt = fragment.indexOf('<', i);
    if (lt < 0) {
      parts.push(fragment.slice(i));
      break;
    }
    if (lt > i) parts.push(fragment.slice(i, lt));
    const tag = parseTagAt(fragment, lt, cache);
    if (tag === null) {
      parts.push('<');
      i = lt + 1;
      continue;
    }
    if (BLOCK_TEXT_TAGS.has(tag.name)) {
      parts.push(preserveBlocks ? '\n' : ' ');
    }
    i = tag.endIndex;
  }
  const decoded = decodeHtmlEntities(parts.join(''));
  if (!preserveBlocks) {
    return collapseWhitespace(decoded);
  }
  return decoded
    .split('\n')
    .map((line) => collapseWhitespace(line))
    .filter((line) => line.length > 0)
    .join('\n');
}

function extractRawLines(text: string): string[] {
  return text
    .split('\n')
    .map((line) => collapseWhitespace(line))
    .filter((line) => line.length > 0);
}

function stripOptionalClosingHashes(raw: string): string {
  const trimmed = raw.trim();
  const stripped = trimmed.replace(/[ \t]+#+$/, '').trimEnd();
  return stripped.length > 0 ? stripped : trimmed;
}

function extractMarkdownHeadingSectionLines(
  text: string,
  targetHeading: string,
  includeSubheadings: boolean,
): string[] | null {
  const explicit = /^(#{1,6})(?:[ \t]+(.*))?$/.exec(targetHeading.trim());
  const requiredLevel = explicit ? explicit[1]!.length : null;
  const normalizedTarget = explicit
    ? stripOptionalClosingHashes(explicit[2] ?? '')
    : targetHeading.trim();
  if (normalizedTarget.length === 0) {
    throw new HtmlExtractError('EXTRACT_SPEC_INVALID', 'section heading must not be empty');
  }

  const lines = text.split('\n');
  let fence: { readonly char: '`' | '~'; readonly length: number } | null = null;
  let startLine = -1;
  let startLevel = 0;
  let endLine = lines.length;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!;
      const char = marker[0] as '`' | '~';
      if (fence === null) {
        if (char === '~' || !fenceMatch[2]!.includes('`')) fence = { char, length: marker.length };
      } else if (
        fence.char === char
        && marker.length >= fence.length
        && fenceMatch[2]!.trim() === ''
      ) {
        fence = null;
      }
      continue;
    }
    if (fence !== null) continue;

    const headingMatch = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
    if (headingMatch === null) continue;
    const level = headingMatch[1]!.length;
    const title = stripOptionalClosingHashes(headingMatch[2] ?? '');

    if (startLine === -1) {
      if (title === normalizedTarget && (requiredLevel === null || level === requiredLevel)) {
        startLine = i;
        startLevel = level;
      }
    } else if (!includeSubheadings || level <= startLevel) {
      endLine = i;
      break;
    }
  }

  if (startLine === -1) return null;
  return lines
    .slice(startLine, endLine)
    .map((line) => collapseWhitespace(line))
    .filter((line) => line.length > 0);
}

function findClosingTagStart(html: string, start: number, tagName: string): number {
  let search = start;
  while (search < html.length) {
    const idx = html.indexOf('</', search);
    if (idx < 0) return -1;
    const afterName = idx + 2 + tagName.length;
    if (afterName <= html.length && html.slice(idx + 2, afterName).toLowerCase() === tagName) {
      return idx;
    }
    search = idx + 2;
  }
  return -1;
}

function extractHtmlHeadingSectionLines(
  sanitized: string,
  targetHeading: string,
  includeSubheadings: boolean,
): string[] | null {
  const explicit = /^(#{1,6})(?:[ \t]+(.*))?$/.exec(targetHeading.trim());
  const requiredLevel = explicit ? explicit[1]!.length : null;
  const normalizedTarget = explicit
    ? stripOptionalClosingHashes(explicit[2] ?? '')
    : targetHeading.trim();

  const cache = createTagScanCache();
  let i = 0;
  let startLevel = 0;
  let contentStart = -1;
  let contentEnd = sanitized.length;

  while (i < sanitized.length) {
    const lt = sanitized.indexOf('<', i);
    if (lt < 0) break;
    const tag = parseTagAt(sanitized, lt, cache);
    if (tag === null) {
      i = lt + 1;
      continue;
    }
    const headingMatch = /^h([1-6])$/.exec(tag.name);
    if (headingMatch !== null && !tag.isClosing) {
      const level = Number.parseInt(headingMatch[1]!, 10);
      const closeIdx = findClosingTagStart(sanitized, tag.endIndex, tag.name);
      const headingInnerEnd = closeIdx < 0 ? sanitized.length : closeIdx;
      const closeTagEnd = closeIdx < 0 ? -1 : findTagEnd(sanitized, closeIdx, cache);
      const closeEnd = closeTagEnd < 0 ? sanitized.length : closeTagEnd + 1;
      const headingText = htmlFragmentToPlainText(sanitized.slice(tag.endIndex, headingInnerEnd), false);

      if (contentStart === -1) {
        if (
          headingText === normalizedTarget
          && (requiredLevel === null || level === requiredLevel)
        ) {
          startLevel = level;
          contentStart = lt;
        }
      } else if (!includeSubheadings || level <= startLevel) {
        contentEnd = lt;
        break;
      }
      i = closeEnd;
      continue;
    }
    i = tag.endIndex;
  }

  if (contentStart === -1) return null;
  const text = htmlFragmentToPlainText(sanitized.slice(contentStart, contentEnd), true);
  return text.split('\n').filter((line) => line.length > 0);
}

interface ParsedTable {
  readonly headers: readonly string[];
  readonly rows: readonly (readonly string[])[];
}

type HtmlDocEvent =
  | { readonly kind: 'heading'; readonly level: number; readonly text: string }
  | { readonly kind: 'table'; readonly table: ParsedTable };

interface TableBuildRow {
  readonly inThead: boolean;
  readonly hasTh: boolean;
  readonly cells: string[];
}

interface TableBuildFrame {
  inThead: boolean;
  rows: TableBuildRow[];
  currentRow: TableBuildRow | null;
  currentCellStart: number | null;
  currentCellColspan: number;
}

function parseHtmlEvents(sanitized: string): HtmlDocEvent[] {
  const events: HtmlDocEvent[] = [];
  const tableStack: TableBuildFrame[] = [];
  const cache = createTagScanCache();
  let activeHeading: { readonly level: number; readonly start: number } | null = null;
  let i = 0;

  const finalizeRow = (frame: TableBuildFrame): void => {
    if (frame.currentRow !== null) {
      if (frame.currentRow.cells.length > 0) {
        frame.rows.push(frame.currentRow);
      }
      frame.currentRow = null;
    }
  };

  while (i < sanitized.length) {
    const lt = sanitized.indexOf('<', i);
    if (lt < 0) break;
    const tag = parseTagAt(sanitized, lt, cache);
    if (tag === null) {
      i = lt + 1;
      continue;
    }

    const headingMatch = /^h([1-6])$/.exec(tag.name);
    if (headingMatch !== null && tableStack.length === 0) {
      if (!tag.isClosing && activeHeading === null) {
        activeHeading = {
          level: Number.parseInt(headingMatch[1]!, 10),
          start: tag.endIndex,
        };
      } else if (tag.isClosing && activeHeading !== null) {
        const headingText = htmlFragmentToPlainText(
          sanitized.slice(activeHeading.start, lt),
          false,
        );
        if (headingText.length > 0) {
          events.push({ kind: 'heading', level: activeHeading.level, text: headingText });
        }
        activeHeading = null;
      }
      i = tag.endIndex;
      continue;
    }

    if (tag.name === 'table' && !tag.isClosing) {
      tableStack.push({
        inThead: false,
        rows: [],
        currentRow: null,
        currentCellStart: null,
        currentCellColspan: 1,
      });
      i = tag.endIndex;
      continue;
    }

    const top = tableStack.at(-1);
    if (top !== undefined) {
      if (tag.name === 'table' && tag.isClosing) {
        if (top.currentCellStart !== null && top.currentRow !== null) {
          const cellText = htmlFragmentToPlainText(
            sanitized.slice(top.currentCellStart, lt),
            false,
          );
          top.currentRow.cells.push(cellText);
          for (let c = 1; c < top.currentCellColspan; c += 1) top.currentRow.cells.push('');
          top.currentCellStart = null;
        }
        finalizeRow(top);
        tableStack.pop();
        if (top.rows.length > 0) {
          const theadIdx = top.rows.findIndex((r) => r.inThead);
          const thIdx = top.rows.findIndex((r) => r.hasTh);
          // Per real-world PPU SSR HTML: fall back to row 0 even when all cells are <td>.
          const headerIdx = theadIdx >= 0 ? theadIdx : thIdx >= 0 ? thIdx : 0;
          const headers = top.rows[headerIdx]!.cells;
          const dataRows = top.rows
            .filter((_, idx) => idx !== headerIdx)
            .map((r) => r.cells);
          events.push({ kind: 'table', table: { headers, rows: dataRows } });
        }
      } else if (tag.name === 'thead') {
        top.inThead = !tag.isClosing;
      } else if (tag.name === 'tbody' || tag.name === 'tfoot') {
        if (!tag.isClosing) top.inThead = false;
      } else if (tag.name === 'tr') {
        if (top.currentCellStart !== null && top.currentRow !== null) {
          const cellText = htmlFragmentToPlainText(
            sanitized.slice(top.currentCellStart, lt),
            false,
          );
          top.currentRow.cells.push(cellText);
          for (let c = 1; c < top.currentCellColspan; c += 1) top.currentRow.cells.push('');
          top.currentCellStart = null;
        }
        finalizeRow(top);
        if (!tag.isClosing) {
          top.currentRow = { inThead: top.inThead, hasTh: false, cells: [] };
        }
      } else if (tag.name === 'th' || tag.name === 'td') {
        if (!tag.isClosing) {
          if (top.currentRow === null) {
            top.currentRow = { inThead: top.inThead, hasTh: false, cells: [] };
          }
          if (top.currentCellStart !== null) {
            const cellText = htmlFragmentToPlainText(
              sanitized.slice(top.currentCellStart, lt),
              false,
            );
            top.currentRow.cells.push(cellText);
            for (let c = 1; c < top.currentCellColspan; c += 1) top.currentRow.cells.push('');
          }
          const rawSpan = tag.attrs.get('colspan');
          const parsedSpan = rawSpan !== undefined && /^\d+$/.test(rawSpan.trim())
            ? Number.parseInt(rawSpan.trim(), 10)
            : 1;
          top.currentCellColspan = Math.min(MAX_COLSPAN, Math.max(1, parsedSpan));
          if (tag.name === 'th') {
            (top.currentRow as { hasTh: boolean }).hasTh = true;
          }
          top.currentCellStart = tag.endIndex;
        } else if (top.currentCellStart !== null && top.currentRow !== null) {
          const cellText = htmlFragmentToPlainText(
            sanitized.slice(top.currentCellStart, lt),
            false,
          );
          top.currentRow.cells.push(cellText);
          for (let c = 1; c < top.currentCellColspan; c += 1) top.currentRow.cells.push('');
          top.currentCellStart = null;
          top.currentCellColspan = 1;
        }
      }
    }

    i = tag.endIndex;
  }

  return events;
}

function splitMarkdownPipeRow(line: string): string[] {
  const cells: string[] = [];
  let current = '';
  let i = 0;
  while (i < line.length) {
    const ch = line[i]!;
    if (ch === '\\' && i + 1 < line.length && (line[i + 1] === '|' || line[i + 1] === '\\')) {
      current += line[i + 1]!;
      i += 2;
      continue;
    }
    if (ch === '|') {
      cells.push(current);
      current = '';
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  cells.push(current);

  if (cells.length > 0 && cells[0]!.trim() === '') cells.shift();
  if (cells.length > 0 && cells.at(-1)!.trim() === '') cells.pop();
  return cells.map((cell) => collapseWhitespace(cell));
}

const GFM_DELIMITER_RE =
  /^\s*\|?(?:\s*:?-+:\s*|\s*:?-+\s*|\s*-+:?\s*)(?:\|(?:\s*:?-+:\s*|\s*:?-+\s*|\s*-+:?\s*))*\s*\|?\s*$/;

function parseMarkdownTables(text: string, afterHeading?: string): ParsedTable[] {
  const lines = text.split('\n');
  let fence: { readonly char: '`' | '~'; readonly length: number } | null = null;
  let headingMatched = afterHeading === undefined;
  const needle = afterHeading !== undefined ? collapseWhitespace(afterHeading).toLowerCase() : '';
  const tables: ParsedTable[] = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceMatch !== null) {
      const marker = fenceMatch[1]!;
      const char = marker[0] as '`' | '~';
      if (fence === null) {
        if (char === '~' || !fenceMatch[2]!.includes('`')) fence = { char, length: marker.length };
      } else if (
        fence.char === char
        && marker.length >= fence.length
        && fenceMatch[2]!.trim() === ''
      ) {
        fence = null;
      }
      continue;
    }
    if (fence !== null) continue;

    if (!headingMatched) {
      const hm = /^ {0,3}(#{1,6})(?:[ \t]+(.*)|[ \t]*)$/.exec(line);
      if (hm !== null) {
        const title = collapseWhitespace(stripOptionalClosingHashes(hm[2] ?? '')).toLowerCase();
        if (title.includes(needle)) headingMatched = true;
      }
      continue;
    }

    if (
      line.includes('|')
      && i + 1 < lines.length
      && GFM_DELIMITER_RE.test(lines[i + 1]!)
    ) {
      const headers = splitMarkdownPipeRow(line);
      const delimCells = splitMarkdownPipeRow(lines[i + 1]!);
      if (headers.length === 0 || delimCells.length !== headers.length) continue;
      const rows: string[][] = [];
      let j = i + 2;
      while (j < lines.length) {
        const rowLine = lines[j]!;
        if (
          rowLine.trim() === ''
          || !rowLine.includes('|')
          || /^ {0,3}(?:`{3,}|~{3,})/.test(rowLine)
          || /^ {0,3}#{1,6}(?:[ \t]+|[ \t]*$)/.test(rowLine)
        ) {
          break;
        }
        rows.push(splitMarkdownPipeRow(rowLine));
        j += 1;
      }
      tables.push({ headers, rows });
      i = j - 1;
    }
  }

  if (!headingMatched) {
    throw new HtmlExtractError(
      'EXTRACT_NO_MATCH',
      `markdown heading "${afterHeading}" not found`,
    );
  }
  return tables;
}

function resolveColumnIndices(
  headers: readonly string[],
  columns: readonly TableColumnSelector[] | undefined,
): number[] {
  if (columns === undefined || columns.length === 0) {
    return headers.map((_, idx) => idx);
  }
  const normalizedHeaders = headers.map((h) => collapseWhitespace(h).toLowerCase());
  const indices: number[] = [];
  for (const selector of columns) {
    if (typeof selector === 'number') {
      if (!Number.isSafeInteger(selector) || selector < 0) {
        throw new HtmlExtractError(
          'EXTRACT_SPEC_INVALID',
          `column index must be a non-negative safe integer (got ${selector})`,
        );
      }
      if (selector >= headers.length) {
        throw new HtmlExtractError(
          'EXTRACT_NO_MATCH',
          `column index ${selector} out of range for table with ${headers.length} columns`,
        );
      }
      indices.push(selector);
    } else if (typeof selector === 'string') {
      const target = collapseWhitespace(selector).toLowerCase();
      if (target.length === 0) {
        throw new HtmlExtractError('EXTRACT_SPEC_INVALID', 'column selector must not be empty');
      }
      let idx = normalizedHeaders.findIndex((h) => h === target);
      if (idx < 0) idx = normalizedHeaders.findIndex((h) => h.includes(target));
      if (idx < 0) {
        throw new HtmlExtractError(
          'EXTRACT_NO_MATCH',
          `column "${selector}" not found in table headers`,
        );
      }
      indices.push(idx);
    } else {
      throw new HtmlExtractError('EXTRACT_SPEC_INVALID', 'column selector must be string or number');
    }
  }
  return indices;
}

function selectAndProjectTables(
  tables: readonly ParsedTable[],
  headerContains: readonly string[] | undefined,
  columns: readonly TableColumnSelector[] | undefined,
): string[] {
  const required = (headerContains ?? [])
    .map((s) => collapseWhitespace(s).toLowerCase())
    .filter((s) => s.length > 0);
  const matched = required.length === 0
    ? tables
    : tables.filter((table) => {
        const headerLower = table.headers.map((h) => collapseWhitespace(h).toLowerCase());
        return required.every((needle) => headerLower.some((cell) => cell.includes(needle)));
      });

  if (matched.length === 0) {
    throw new HtmlExtractError('EXTRACT_NO_MATCH', 'no table matched selector criteria');
  }

  const lines: string[] = [];
  for (const table of matched) {
    const colIndices = resolveColumnIndices(table.headers, columns);
    for (const row of table.rows) {
      const projected = colIndices.map((idx) => row[idx] ?? '');
      if (projected.some((cell) => cell.length > 0)) {
        lines.push(projected.join(' | '));
      }
    }
  }
  return lines;
}

function stripXmlCommentsPreservingCdata(xml: string): string {
  const out: string[] = [];
  let i = 0;
  while (i < xml.length) {
    const nextComment = xml.indexOf('<!--', i);
    const nextCdata = xml.indexOf('<![CDATA[', i);
    if (nextComment < 0 && nextCdata < 0) {
      out.push(xml.slice(i));
      break;
    }
    if (nextCdata >= 0 && (nextComment < 0 || nextCdata < nextComment)) {
      const end = xml.indexOf(']]>', nextCdata + 9);
      if (end < 0) {
        out.push(xml.slice(i));
        break;
      }
      out.push(xml.slice(i, end + 3));
      i = end + 3;
    } else {
      out.push(xml.slice(i, nextComment));
      const end = xml.indexOf('-->', nextComment + 4);
      if (end < 0) break;
      i = end + 3;
    }
  }
  return out.join('');
}

function extractXmlElementText(block: string, tagName: string): string {
  const lower = block.toLowerCase();
  const openNeedle = `<${tagName}`;
  let search = 0;
  while (search < lower.length) {
    const idx = lower.indexOf(openNeedle, search);
    if (idx < 0) return '';
    const afterName = idx + openNeedle.length;
    const next = lower[afterName] ?? '';
    if (next !== '>' && next !== '/' && !/\s/.test(next)) {
      search = afterName;
      continue;
    }
    const openEnd = findTagEnd(block, afterName);
    if (openEnd < 0) return '';
    if (block.slice(afterName, openEnd).trimEnd().endsWith('/')) {
      return '';
    }
    const closeNeedle = `</${tagName}`;
    const closeIdx = lower.indexOf(closeNeedle, openEnd + 1);
    if (closeIdx < 0) return '';
    let raw = block.slice(openEnd + 1, closeIdx);
    const cdataParts: string[] = [];
    let ci = 0;
    while (ci < raw.length) {
      const cs = raw.indexOf('<![CDATA[', ci);
      if (cs < 0) {
        cdataParts.push(htmlFragmentToPlainText(raw.slice(ci), false));
        break;
      }
      if (cs > ci) cdataParts.push(htmlFragmentToPlainText(raw.slice(ci, cs), false));
      const ce = raw.indexOf(']]>', cs + 9);
      if (ce < 0) {
        cdataParts.push(decodeHtmlEntities(raw.slice(cs + 9)));
        break;
      }
      cdataParts.push(decodeHtmlEntities(raw.slice(cs + 9, ce)));
      ci = ce + 3;
    }
    raw = collapseWhitespace(cdataParts.join(''));
    return raw;
  }
  return '';
}

function extractAtomLinkHref(block: string): string {
  const cache = createTagScanCache();
  let i = 0;
  let fallback = '';
  while (i < block.length) {
    const lt = block.indexOf('<', i);
    if (lt < 0) break;
    const tag = parseTagAt(block, lt, cache);
    if (tag === null) {
      i = lt + 1;
      continue;
    }
    if (tag.name === 'link' && !tag.isClosing) {
      const href = decodeHtmlEntities(tag.attrs.get('href') ?? '').trim();
      const rel = (tag.attrs.get('rel') ?? '').trim().toLowerCase();
      if (href.length > 0) {
        if (rel === 'alternate') return href;
        if (fallback === '') fallback = href;
      }
    }
    i = tag.endIndex;
  }
  return fallback;
}

function extractRssAtomLines(xmlRaw: string): string[] {
  const xml = stripXmlCommentsPreservingCdata(xmlRaw);
  const isAtom = /<feed(?=[\s>/])/i.test(xml);
  const isRss = /<(?:rss|rdf:RDF)(?=[\s>/])/i.test(xml);
  if (!isAtom && !isRss) {
    throw new HtmlExtractError(
      'EXTRACT_INVALID_FORMAT',
      'document is not a valid RSS or Atom feed',
    );
  }
  const itemTag = isAtom ? 'entry' : 'item';
  const lower = xml.toLowerCase();
  const openNeedle = `<${itemTag}`;
  const closeNeedle = `</${itemTag}`;
  const items: string[] = [];
  let cursor = 0;

  while (cursor < lower.length && items.length < MAX_RSS_ITEMS) {
    const start = lower.indexOf(openNeedle, cursor);
    if (start < 0) break;
    const afterName = start + openNeedle.length;
    const next = lower[afterName] ?? '';
    if (next !== '>' && !/\s/.test(next)) {
      cursor = afterName;
      continue;
    }
    const openEnd = findTagEnd(xml, afterName);
    if (openEnd < 0) break;
    const closeIdx = lower.indexOf(closeNeedle, openEnd + 1);
    if (closeIdx < 0) break;
    const block = xml.slice(openEnd + 1, closeIdx);
    const title = extractXmlElementText(block, 'title');
    const id = isAtom ? extractXmlElementText(block, 'id') : extractXmlElementText(block, 'guid');
    const link = isAtom
      ? (extractAtomLinkHref(block) || extractXmlElementText(block, 'link'))
      : extractXmlElementText(block, 'link');
    const line = [title, id, link].filter((part) => part.length > 0).join(' | ');
    if (line.length > 0) items.push(line);
    const closeEnd = findTagEnd(xml, closeIdx + closeNeedle.length);
    cursor = closeEnd < 0 ? xml.length : closeEnd + 1;
  }

  return items;
}

interface RegexNodeStats {
  readonly containsQuantifier: boolean;
  readonly containsAlternation: boolean;
  readonly canMatchEmpty: boolean;
}

function normalizeRegexFlags(flags: string | undefined): string {
  const input = flags ?? 'g';
  if (typeof input !== 'string' || input.length > 4) {
    throw new HtmlExtractError('EXTRACT_SPEC_INVALID', 'regex flags must be a subset of g, i, m, u');
  }
  const seen = new Set<string>();
  for (const ch of input) {
    if (ch !== 'g' && ch !== 'i' && ch !== 'm' && ch !== 'u') {
      throw new HtmlExtractError(
        'EXTRACT_SPEC_INVALID',
        `unsupported regex flag "${ch}" (allowed: g, i, m, u)`,
      );
    }
    if (seen.has(ch)) {
      throw new HtmlExtractError('EXTRACT_SPEC_INVALID', `duplicate regex flag "${ch}"`);
    }
    seen.add(ch);
  }
  seen.add('g');
  return ['g', 'i', 'm', 'u'].filter((ch) => seen.has(ch)).join('');
}

export function validateSafeSubsetRegex(pattern: string, flags?: string): void {
  if (
    typeof pattern !== 'string'
    || pattern.length === 0
    || pattern.length > MAX_REGEX_PATTERN_LENGTH
  ) {
    throw new HtmlExtractError(
      'EXTRACT_SPEC_INVALID',
      `regex pattern length must be between 1 and ${MAX_REGEX_PATTERN_LENGTH}`,
    );
  }
  const effectiveFlags = normalizeRegexFlags(flags);

  let pos = 0;
  let nodes = 0;
  const bumpNode = (): void => {
    nodes += 1;
    if (nodes > MAX_REGEX_AST_NODES) {
      throw new HtmlExtractError(
        'EXTRACT_REGEX_UNSAFE',
        `regex exceeds maximum AST node budget (${MAX_REGEX_AST_NODES})`,
      );
    }
  };

  const parseQuantifier = (): { readonly min: number; readonly max: number | null } | null => {
    const ch = pattern[pos];
    if (ch === '*') {
      pos += 1;
      if (pattern[pos] === '?') pos += 1;
      return { min: 0, max: null };
    }
    if (ch === '+') {
      pos += 1;
      if (pattern[pos] === '?') pos += 1;
      return { min: 1, max: null };
    }
    if (ch === '?') {
      pos += 1;
      if (pattern[pos] === '?') pos += 1;
      return { min: 0, max: 1 };
    }
    if (ch === '{') {
      const m = /^\{(\d+)(?:,(\d*))?\}/.exec(pattern.slice(pos));
      if (m !== null) {
        const min = Number.parseInt(m[1]!, 10);
        const max = m[2] === undefined
          ? min
          : m[2] === ''
            ? null
            : Number.parseInt(m[2], 10);
        if (
          min > MAX_REGEX_REPEAT_BOUND
          || (max !== null && (max > MAX_REGEX_REPEAT_BOUND || max < min))
        ) {
          throw new HtmlExtractError(
            'EXTRACT_REGEX_UNSAFE',
            `regex quantifier bound exceeds ${MAX_REGEX_REPEAT_BOUND} or is inverted`,
          );
        }
        pos += m[0].length;
        if (pattern[pos] === '?') pos += 1;
        return { min, max };
      }
    }
    return null;
  };

  const parseExpression = (depth: number): RegexNodeStats => {
    if (depth > MAX_REGEX_AST_DEPTH) {
      throw new HtmlExtractError(
        'EXTRACT_REGEX_UNSAFE',
        `regex nesting depth exceeds ${MAX_REGEX_AST_DEPTH}`,
      );
    }
    const branches: RegexNodeStats[] = [parseSequence(depth)];
    while (pos < pattern.length && pattern[pos] === '|') {
      pos += 1;
      branches.push(parseSequence(depth));
    }
    return {
      containsQuantifier: branches.some((b) => b.containsQuantifier),
      containsAlternation: branches.length > 1 || branches.some((b) => b.containsAlternation),
      canMatchEmpty: branches.some((b) => b.canMatchEmpty),
    };
  };

  const parseSequence = (depth: number): RegexNodeStats => {
    let containsQuantifier = false;
    let containsAlternation = false;
    let canMatchEmpty = true;

    while (pos < pattern.length && pattern[pos] !== '|' && pattern[pos] !== ')') {
      const atom = parseAtom(depth);
      const quant = parseQuantifier();
      if (quant !== null) {
        // Forbid chained quantifiers such as a++, a**, a{1,2}+.
        if (pos < pattern.length && (pattern[pos] === '*' || pattern[pos] === '+' || pattern[pos] === '?')) {
          throw new HtmlExtractError('EXTRACT_REGEX_UNSAFE', 'chained regex quantifiers are forbidden');
        }
        if (pos < pattern.length && pattern[pos] === '{' && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(pos))) {
          throw new HtmlExtractError('EXTRACT_REGEX_UNSAFE', 'chained regex quantifiers are forbidden');
        }
        const isRepeating = quant.max === null || quant.max >= 2;
        if (
          isRepeating
          && (atom.containsQuantifier || atom.containsAlternation || atom.canMatchEmpty)
        ) {
          throw new HtmlExtractError(
            'EXTRACT_REGEX_UNSAFE',
            'repeating quantifier over quantified, alternating, or nullable subexpression is forbidden',
          );
        }
        containsQuantifier = true;
        if (atom.containsAlternation) containsAlternation = true;
        if (quant.min > 0 && !atom.canMatchEmpty) {
          canMatchEmpty = false;
        }
      } else {
        if (atom.containsQuantifier) containsQuantifier = true;
        if (atom.containsAlternation) containsAlternation = true;
        if (!atom.canMatchEmpty) canMatchEmpty = false;
      }
    }
    return { containsQuantifier, containsAlternation, canMatchEmpty };
  };

  const parseAtom = (depth: number): RegexNodeStats => {
    bumpNode();
    const ch = pattern[pos]!;
    if (ch === '*' || ch === '+' || ch === '?') {
      throw new HtmlExtractError('EXTRACT_SPEC_INVALID', `unexpected quantifier "${ch}"`);
    }
    if (ch === '(') {
      pos += 1;
      if (pattern[pos] === '?') {
        if (pattern[pos + 1] === ':') {
          pos += 2;
        } else if (pattern[pos + 1] === '<') {
          const rest = pattern.slice(pos + 2);
          const nameMatch = /^([A-Za-z_][A-Za-z0-9_]{0,31})>/.exec(rest);
          if (nameMatch === null) {
            throw new HtmlExtractError(
              'EXTRACT_REGEX_UNSAFE',
              'lookbehinds and malformed named groups are forbidden',
            );
          }
          pos += 2 + nameMatch[0].length;
        } else {
          throw new HtmlExtractError(
            'EXTRACT_REGEX_UNSAFE',
            'lookaheads and unsupported group modifiers are forbidden',
          );
        }
      }
      const inner = parseExpression(depth + 1);
      if (pattern[pos] !== ')') {
        throw new HtmlExtractError('EXTRACT_SPEC_INVALID', 'unclosed regex group');
      }
      pos += 1;
      return inner;
    }
    if (ch === '[') {
      pos += 1;
      while (pos < pattern.length) {
        if (pattern[pos] === '\\') {
          pos += 2;
          continue;
        }
        if (pattern[pos] === ']') {
          pos += 1;
          return { containsQuantifier: false, containsAlternation: false, canMatchEmpty: false };
        }
        pos += 1;
      }
      throw new HtmlExtractError('EXTRACT_SPEC_INVALID', 'unclosed regex character class');
    }
    if (ch === '\\') {
      pos += 1;
      if (pos >= pattern.length) {
        throw new HtmlExtractError('EXTRACT_SPEC_INVALID', 'trailing backslash in regex');
      }
      const next = pattern[pos]!;
      if (next >= '1' && next <= '9') {
        throw new HtmlExtractError('EXTRACT_REGEX_UNSAFE', 'regex backreferences are forbidden');
      }
      if (next === 'k') {
        throw new HtmlExtractError(
          'EXTRACT_REGEX_UNSAFE',
          'named regex backreferences are forbidden',
        );
      }
      pos += 1;
      const isAssertion = next === 'b' || next === 'B';
      return { containsQuantifier: false, containsAlternation: false, canMatchEmpty: isAssertion };
    }
    if (ch === '^' || ch === '$') {
      pos += 1;
      return { containsQuantifier: false, containsAlternation: false, canMatchEmpty: true };
    }
    pos += 1;
    return { containsQuantifier: false, containsAlternation: false, canMatchEmpty: false };
  };

  parseExpression(0);
  if (pos !== pattern.length) {
    throw new HtmlExtractError('EXTRACT_SPEC_INVALID', 'unexpected closing parenthesis in regex');
  }

  try {
    void new RegExp(pattern, effectiveFlags);
  } catch (err) {
    throw new HtmlExtractError(
      'EXTRACT_SPEC_INVALID',
      `invalid regex syntax: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

const WORKER_SOURCE = `
'use strict';
const { parentPort, workerData } = require('node:worker_threads');
const { text, pattern, flags, group, maxMatches, maxMatchChars } = workerData;
const re = new RegExp(pattern, flags);
const matches = [];
let match;
while ((match = re.exec(text)) !== null && matches.length < maxMatches) {
  if (match[0].length === 0) {
    const cp = text.codePointAt(re.lastIndex);
    re.lastIndex += cp !== undefined && cp > 0xffff ? 2 : 1;
    if (re.lastIndex > text.length) break;
    continue;
  }
  const target = group === 0 ? match[0] : (match[group] ?? '');
  matches.push(target.length > maxMatchChars ? target.slice(0, maxMatchChars) : target);
}
parentPort.postMessage({ matches });
`;

export async function runRegexAllInWorker(
  text: string,
  pattern: string,
  flags: string,
  options?: {
    readonly group?: number | undefined;
    readonly timeoutMs?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<readonly string[]> {
  const effectiveFlags = normalizeRegexFlags(flags);
  const group = options?.group ?? 0;
  if (!Number.isSafeInteger(group) || group < 0 || group > 16) {
    throw new HtmlExtractError('EXTRACT_SPEC_INVALID', 'regex group must be an integer 0..16');
  }
  const timeoutMs = Math.min(
    MAX_REGEX_WORKER_TIMEOUT_MS,
    Math.max(10, options?.timeoutMs ?? DEFAULT_REGEX_WORKER_TIMEOUT_MS),
  );
  if (options?.signal?.aborted) {
    throw new HtmlExtractError('EXTRACT_REGEX_TIMEOUT', 'regex execution aborted before start');
  }

  const worker = new Worker(WORKER_SOURCE, {
    eval: true,
    workerData: {
      text,
      pattern,
      flags: effectiveFlags,
      group,
      maxMatches: MAX_REGEX_MATCHES,
      maxMatchChars: MAX_REGEX_MATCH_CHARS,
    },
    resourceLimits: {
      maxOldGenerationSizeMb: 64,
      maxYoungGenerationSizeMb: 16,
    },
  });

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;

  try {
    return await new Promise<readonly string[]>((resolve, reject) => {
      let settled = false;
      const doneError = (err: HtmlExtractError): void => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      timer = setTimeout(() => {
        void worker.terminate();
        doneError(
          new HtmlExtractError(
            'EXTRACT_REGEX_TIMEOUT',
            `regex execution exceeded ${timeoutMs}ms wall-clock limit`,
          ),
        );
      }, timeoutMs);

      onAbort = (): void => {
        void worker.terminate();
        doneError(
          new HtmlExtractError('EXTRACT_REGEX_TIMEOUT', 'regex execution aborted by caller'),
        );
      };
      options?.signal?.addEventListener('abort', onAbort, { once: true });

      worker.once('message', (payload: unknown) => {
        if (settled) return;
        if (
          typeof payload === 'object'
          && payload !== null
          && 'matches' in payload
          && Array.isArray((payload as { matches: unknown }).matches)
        ) {
          settled = true;
          const matches = (payload as { matches: unknown[] }).matches
            .filter((item): item is string => typeof item === 'string');
          resolve(Object.freeze(matches));
          return;
        }
        doneError(new HtmlExtractError('EXTRACT_INVALID_FORMAT', 'malformed regex worker response'));
      });

      worker.once('error', (err: Error) => {
        doneError(
          new HtmlExtractError('EXTRACT_SPEC_INVALID', `regex worker error: ${err.message}`),
        );
      });

      worker.once('exit', (code: number) => {
        if (!settled && code !== 0) {
          doneError(
            new HtmlExtractError(
              'EXTRACT_REGEX_TIMEOUT',
              `regex worker terminated unexpectedly with exit code ${code}`,
            ),
          );
        }
      });
    });
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (onAbort !== undefined) options?.signal?.removeEventListener('abort', onAbort);
    await worker.terminate().catch(() => 0);
  }
}

function truncateUtf8Codepoints(input: string, maxBytes: number): string {
  let bytes = 0;
  let end = 0;
  for (const ch of input) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return input.slice(0, end);
}

export function canonicalizeExtractedTokens(rawItems: readonly string[]): {
  readonly tokens: readonly string[];
  readonly truncatedTokenCount: number;
  readonly canonicalSha256: `sha256:${string}`;
} {
  const unique = new Set<string>();
  for (const item of rawItems) {
    const normalized = collapseWhitespace(item);
    if (normalized.length === 0) continue;
    if (Buffer.byteLength(normalized, 'utf8') <= MAX_CANONICAL_TOKEN_BYTES) {
      unique.add(normalized);
    } else {
      const tailHash = createHash('sha256').update(normalized, 'utf8').digest('hex').slice(0, 16);
      // '…' (3 bytes) + '#' (1 byte) + 16 hex = 20 bytes; 231 + 20 = 251 <= 256 UTF-8 bytes.
      const prefix = truncateUtf8Codepoints(normalized, 231);
      unique.add(`${prefix}\u2026#${tailHash}`);
    }
  }

  const sorted = [...unique].sort((a, b) =>
    Buffer.compare(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8')),
  );
  const tokens = Object.freeze(sorted.slice(0, MAX_CANONICAL_TOKENS));
  const truncatedTokenCount = Math.max(0, sorted.length - tokens.length);
  const digest = createHash('sha256').update(canonical(sorted), 'utf8').digest('hex');
  return Object.freeze({
    tokens,
    truncatedTokenCount,
    canonicalSha256: `sha256:${digest}` as const,
  });
}

export async function extractDocument(
  rawBytes: Uint8Array,
  spec: ExtractSpec,
  options?: {
    readonly contentType?: string | null | undefined;
    readonly maxInputBytes?: number | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<CanonicalExtractResult> {
  const { text, charset } = decodeDocumentBytes(rawBytes, options?.contentType, {
    maxBytes: options?.maxInputBytes,
  });

  let extractedItems: readonly string[];
  switch (spec.mode) {
    case 'raw':
      extractedItems = extractRawLines(text);
      break;
    case 'section': {
      const includeSubheadings = spec.includeSubheadings ?? true;
      let lines = extractMarkdownHeadingSectionLines(text, spec.heading, includeSubheadings);
      if (lines === null && /<h[1-6](?=[\s>])/i.test(text)) {
        lines = extractHtmlHeadingSectionLines(
          sanitizeHtml(text),
          spec.heading,
          includeSubheadings,
        );
      }
      if (lines === null) {
        throw new HtmlExtractError(
          'EXTRACT_NO_MATCH',
          `section heading "${spec.heading}" not found`,
        );
      }
      extractedItems = lines;
      break;
    }
    case 'html-text': {
      const sanitized = sanitizeHtml(text);
      extractedItems = htmlFragmentToPlainText(sanitized, true)
        .split('\n')
        .filter((line) => line.length > 0);
      break;
    }
    case 'html-table': {
      const sanitized = sanitizeHtml(text);
      const events = parseHtmlEvents(sanitized);
      let startIdx = 0;
      if (spec.afterHeading !== undefined) {
        const needle = collapseWhitespace(spec.afterHeading).toLowerCase();
        const headingIdx = events.findIndex(
          (ev) => ev.kind === 'heading' && ev.text.toLowerCase().includes(needle),
        );
        if (headingIdx < 0) {
          throw new HtmlExtractError(
            'EXTRACT_NO_MATCH',
            `HTML heading "${spec.afterHeading}" not found`,
          );
        }
        startIdx = headingIdx + 1;
      }
      const tables = events
        .slice(startIdx)
        .filter((ev): ev is Extract<HtmlDocEvent, { kind: 'table' }> => ev.kind === 'table')
        .map((ev) => ev.table);
      extractedItems = selectAndProjectTables(tables, spec.headerContains, spec.columns);
      break;
    }
    case 'markdown-table': {
      const tables = parseMarkdownTables(text, spec.afterHeading);
      extractedItems = selectAndProjectTables(tables, spec.headerContains, spec.columns);
      break;
    }
    case 'rss-atom':
      extractedItems = extractRssAtomLines(text);
      break;
    case 'regex-all': {
      validateSafeSubsetRegex(spec.pattern, spec.flags);
      extractedItems = await runRegexAllInWorker(
        text,
        spec.pattern,
        spec.flags ?? 'g',
        {
          group: spec.group,
          timeoutMs: spec.timeoutMs,
          signal: options?.signal,
        },
      );
      break;
    }
    default:
      throw new HtmlExtractError(
        'EXTRACT_SPEC_INVALID',
        `unsupported extract mode "${String((spec as { mode?: unknown }).mode)}"`,
      );
  }

  const { tokens, truncatedTokenCount, canonicalSha256 } =
    canonicalizeExtractedTokens(extractedItems);
  const renderedText = truncateUtf8Codepoints(extractedItems.join('\n'), MAX_RENDERED_TEXT_BYTES);

  return Object.freeze({
    mode: spec.mode,
    charset,
    tokens,
    truncatedTokenCount,
    canonicalSha256,
    renderedText,
  });
}

function isSafeMarkdownHref(href: string): boolean {
  const trimmed = href.trim();
  if (trimmed.length === 0) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('#') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return true;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

export function htmlToMarkdown(
  html: string,
  options?: { readonly maxBytes?: number | undefined },
): string {
  const sanitized = sanitizeHtml(html);
  const out: string[] = [];
  const cache = createTagScanCache();
  let inPre = false;
  let activeLinkHref: string | null = null;
  let activeLinkText = '';
  let tableHeaderEmitted = false;
  let tableCellCount = 0;
  let tableDepth = 0;
  let i = 0;

  const pushText = (raw: string): void => {
    const decoded = decodeHtmlEntities(raw);
    if (activeLinkHref !== null) {
      activeLinkText += decoded;
    } else if (inPre) {
      out.push(decoded);
    } else {
      out.push(decoded.replace(/[\s\u00a0]+/g, ' '));
    }
  };

  while (i < sanitized.length) {
    const lt = sanitized.indexOf('<', i);
    if (lt < 0) {
      pushText(sanitized.slice(i));
      break;
    }
    if (lt > i) pushText(sanitized.slice(i, lt));
    const tag = parseTagAt(sanitized, lt, cache);
    if (tag === null) {
      pushText('<');
      i = lt + 1;
      continue;
    }

    const headingMatch = /^h([1-6])$/.exec(tag.name);
    if (headingMatch !== null) {
      if (!tag.isClosing) {
        out.push(`\n\n${'#'.repeat(Number.parseInt(headingMatch[1]!, 10))} `);
      } else {
        out.push('\n\n');
      }
    } else if (tag.name === 'a') {
      if (!tag.isClosing) {
        const href = decodeHtmlEntities(tag.attrs.get('href') ?? '').trim();
        activeLinkHref = isSafeMarkdownHref(href) ? href : '';
        activeLinkText = '';
      } else if (activeLinkHref !== null) {
        const label = collapseWhitespace(activeLinkText);
        if (activeLinkHref.length > 0 && label.length > 0) {
          out.push(`[${label}](${activeLinkHref})`);
        } else {
          out.push(label);
        }
        activeLinkHref = null;
        activeLinkText = '';
      }
    } else if (tag.name === 'pre') {
      if (!tag.isClosing) {
        inPre = true;
        out.push('\n\n```\n');
      } else {
        inPre = false;
        out.push('\n```\n\n');
      }
    } else if (tag.name === 'code' && !inPre) {
      out.push('`');
    } else if (tag.name === 'strong' || tag.name === 'b') {
      out.push('**');
    } else if (tag.name === 'em' || tag.name === 'i') {
      out.push('*');
    } else if (tag.name === 'li') {
      out.push(!tag.isClosing ? '\n- ' : '');
    } else if (tag.name === 'blockquote') {
      out.push(!tag.isClosing ? '\n\n> ' : '\n\n');
    } else if (tag.name === 'br') {
      out.push('\n');
    } else if (tag.name === 'hr') {
      out.push('\n\n---\n\n');
    } else if (tag.name === 'table') {
      if (!tag.isClosing) {
        tableDepth += 1;
        if (tableDepth === 1) tableHeaderEmitted = false;
      } else {
        tableDepth = Math.max(0, tableDepth - 1);
      }
      out.push('\n\n');
    } else if (tag.name === 'tr') {
      if (!tag.isClosing) {
        tableCellCount = 0;
        out.push('\n| ');
      } else if (tableDepth === 1 && !tableHeaderEmitted && tableCellCount > 0) {
        tableHeaderEmitted = true;
        out.push(`\n| ${Array.from({ length: tableCellCount }, () => '---').join(' | ')} |`);
      }
    } else if (tag.name === 'td' || tag.name === 'th') {
      if (tag.isClosing) {
        tableCellCount += 1;
        out.push(' | ');
      }
    } else if (tag.name === 'p' || tag.name === 'div' || tag.name === 'section' || tag.name === 'article' || tag.name === 'main') {
      out.push('\n\n');
    } else if (tag.name === 'ul' || tag.name === 'ol') {
      out.push('\n\n');
    }

    i = tag.endIndex;
  }

  const normalized = out
    .join('')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (options?.maxBytes !== undefined) {
    return truncateUtf8Codepoints(normalized, options.maxBytes);
  }
  return normalized;
}
