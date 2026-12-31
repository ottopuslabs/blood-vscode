import { Token, tokenize } from './lexer';

export type DeclKind = 'fn' | 'struct' | 'enum' | 'trait' | 'impl' | 'service' | 'layer' | 'bundle' | 'type' | 'const' | 'test' | 'prop'
  | 'field' | 'variant' | 'operation';

export interface Param {
  name: string;
  type: string;
  mode?: string;
  start: number;
  end: number;
}

export interface Decl {
  kind: DeclKind;
  /** As written: `Color.mix`, `math.Vec3`, or a test's text. */
  name: string;
  /** The last part of the name: `mix`. */
  simple: string;
  /** What comes before the last part: `Color`. Members have their container's name here. */
  owner: string;
  namespace: string;
  /** The offsets of `simple`. */
  nameStart: number;
  nameEnd: number;
  start: number;
  end: number;
  /** Where the body's braces open and close, when it has them. */
  bodyStart?: number;
  bodyEnd?: number;
  signature: string;
  doc: string;
  attributes: string[];
  isPrivate: boolean;
  params?: Param[];
  returns?: string;
  /** A field's or constant's type. */
  type?: string;
  members: Decl[];
}

export interface ParsedFile {
  source: string;
  /** Every token but comments. */
  tokens: Token[];
  comments: Token[];
  decls: Decl[];
}

const DECL_WORDS = new Set(['fn', 'struct', 'enum', 'trait', 'impl', 'service', 'layer', 'bundle', 'type', 'const', 'test', 'prop']);
const MODIFIERS = new Set(['pub', 'priv', 'linear', 'shareable', 'extern', 'default', 'move', 'view']);
const OPEN = new Set(['(', '[', '{']);
const CLOSE = new Set([')', ']', '}']);

/** The index of the bracket that closes the one at `open`, or the last token's. */
export function matching(tokens: Token[], open: number, limit = tokens.length): number {
  let depth = 0;
  for (let i = open; i < limit; i++) {
    const t = tokens[i];
    if (t.kind !== 'punct') continue;
    if (OPEN.has(t.text)) depth++;
    else if (CLOSE.has(t.text) && --depth === 0) return i;
  }
  return limit - 1;
}

/** Skip `<...>` that starts at `at`. */
export function skipAngles(tokens: Token[], at: number, limit: number): number {
  let depth = 0;
  for (let i = at; i < limit; i++) {
    const t = tokens[i].text;
    if (tokens[i].kind !== 'punct') continue;
    if (t === '<') depth++;
    else if (t === '>' && --depth === 0) return i + 1;
    else if (t === '{' || t === ';') return at;
  }
  return at;
}

export function squash(text: string): string {
  return text.replace(/\/\/[^\n]*/g, '').replace(/\s+/g, ' ').replace(/([([]) /g, '$1').replace(/,? ([)\]])/g, '$1').trim();
}

export function parse(source: string): ParsedFile {
  const all = tokenize(source);
  const tokens = all.filter((t) => t.kind !== 'comment' && t.kind !== 'doc');
  const comments = all.filter((t) => t.kind === 'comment' || t.kind === 'doc');
  const file: ParsedFile = { source, tokens, comments, decls: [] };
  const docEnds = new Map<number, Token>();
  for (const c of comments) if (c.kind === 'doc') docEnds.set(lineOf(source, c.start), c);
  const ctx: Context = { source, tokens, docs: docEnds };

  let namespace = '';
  let i = 0;
  while (i < tokens.length) {
    if (tokens[i].text === 'namespace' && tokens[i].kind === 'ident') {
      const path = readPath(tokens, i + 1, tokens.length);
      namespace = path.name;
      i = path.next;
      continue;
    }
    const got = readDecl(ctx, i, tokens.length, namespace, '');
    if (got) {
      file.decls.push(got.decl);
      i = got.next;
    } else {
      i = tokens[i].kind === 'punct' && tokens[i].text === '{' ? matching(tokens, i) + 1 : i + 1;
    }
  }
  return file;
}

interface Context {
  source: string;
  tokens: Token[];
  docs: Map<number, Token>;
}

const lineCache: { source: string; starts: number[] } = { source: '', starts: [0] };

function lineOf(source: string, offset: number): number {
  if (lineCache.source !== source) {
    lineCache.source = source;
    lineCache.starts = [0];
    for (let n = source.indexOf('\n'); n >= 0; n = source.indexOf('\n', n + 1)) lineCache.starts.push(n + 1);
  }
  let lo = 0;
  let hi = lineCache.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (lineCache.starts[mid] <= offset) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

function docAbove(ctx: Context, start: number): string {
  const lines: string[] = [];
  for (let line = lineOf(ctx.source, start) - 1; ; line--) {
    const doc = ctx.docs.get(line);
    if (!doc) break;
    lines.unshift(doc.text.replace(/^\/\/\/ ?/, '').trimEnd());
  }
  return lines.join('\n');
}

function readPath(tokens: Token[], at: number, limit: number): { name: string; last?: Token; next: number } {
  let i = at;
  let name = '';
  let last: Token | undefined;
  while (i < limit && tokens[i].kind === 'ident') {
    last = tokens[i];
    name += (name ? '.' : '') + last.text;
    i++;
    if (tokens[i]?.text === '.' && tokens[i + 1]?.kind === 'ident') i++;
    else break;
  }
  return { name, last, next: i };
}

function readDecl(ctx: Context, at: number, limit: number, namespace: string, container: string): { decl: Decl; next: number } | undefined {
  const { tokens, source } = ctx;
  let i = at;
  const attributes: string[] = [];
  let isPrivate = false;
  while (i < limit) {
    const t = tokens[i];
    if (t.kind === 'attribute') {
      const from = t.start;
      i++;
      if (tokens[i]?.text === '(' && tokens[i].start === t.end) i = matching(tokens, i, limit) + 1;
      attributes.push(source.slice(from, tokens[i - 1].end));
    } else if (t.kind === 'ident' && MODIFIERS.has(t.text)) {
      if (t.text === 'priv') isPrivate = true;
      i++;
      if (t.text === 'extern' && tokens[i]?.kind === 'string') i++;
    } else {
      break;
    }
  }
  const word = tokens[i];
  if (!word || word.kind !== 'ident' || !DECL_WORDS.has(word.text)) return undefined;
  const kind = word.text as DeclKind;
  let headStart = at;
  while (tokens[headStart].kind === 'attribute') {
    headStart++;
    if (tokens[headStart]?.text === '(') headStart = matching(tokens, headStart, limit) + 1;
  }
  i++;
  const base: Decl = {
    kind: container && kind === 'fn' ? 'operation' : kind,
    name: '', simple: '', owner: container, namespace,
    nameStart: word.start, nameEnd: word.end, start: tokens[at].start, end: word.end,
    signature: '', doc: docAbove(ctx, tokens[at].start), attributes, isPrivate, members: [],
  };

  if (kind === 'test' || kind === 'prop') {
    const text = tokens[i];
    if (text?.kind !== 'string') return undefined;
    base.name = base.simple = text.text.slice(1, -1);
    base.nameStart = text.start;
    base.nameEnd = text.end;
    i++;
  } else {
    if (kind === 'impl' && tokens[i]?.text === '<') i = skipAngles(tokens, i, limit);
    const path = readPath(tokens, i, limit);
    if (!path.last) return undefined;
    base.name = container ? `${container}.${path.name}` : path.name;
    base.simple = path.last.text;
    base.owner = container || path.name.slice(0, Math.max(0, path.name.length - path.last.text.length - 1));
    base.nameStart = path.last.start;
    base.nameEnd = path.last.end;
    i = path.next;
  }

  if (tokens[i]?.text === '<') i = skipAngles(tokens, i, limit);
  if (tokens[i]?.text === '(' && kind !== 'const' && kind !== 'type') {
    const close = matching(tokens, i, limit);
    base.params = readParams(ctx, i + 1, close);
    i = close + 1;
    if (tokens[i]?.text === '->') {
      const from = i + 1;
      i = typeEnd(tokens, from, limit);
      base.returns = squash(source.slice(tokens[from]?.start ?? 0, tokens[i - 1]?.end ?? 0));
    }
  } else if (tokens[i]?.text === ':' && (kind === 'const' || kind === 'layer')) {
    const from = i + 1;
    i = typeEnd(tokens, from, limit);
    base.type = squash(source.slice(tokens[from]?.start ?? 0, tokens[i - 1]?.end ?? 0));
  } else if (kind === 'impl' && tokens[i]?.text === 'for') {
    const from = i + 1;
    i = typeEnd(tokens, from, limit);
    base.type = squash(source.slice(tokens[from]?.start ?? 0, tokens[i - 1]?.end ?? 0));
  }

  // Find the body: the first `{` that isn't a `needs`, `fails`, `ensures` or `from` clause.
  let end = i - 1;
  let headEnd = i - 1;
  for (; i < limit; i++) {
    const t = tokens[i];
    if (t.text === '{' && t.kind === 'punct') {
      const close = matching(tokens, i, limit);
      const before = tokens[i - 1]?.text;
      if (before === 'needs' || before === 'fails' || before === 'ensures' || before === 'from') {
        end = headEnd = i = close;
        continue;
      }
      if (kind === 'const' || kind === 'type') {
        end = i = close;
        continue;
      }
      base.bodyStart = t.start;
      base.bodyEnd = tokens[close].end;
      end = close;
      i++;
      if (kind === 'struct') base.members = readFields(ctx, i, close, base);
      else if (kind === 'enum') base.members = readVariants(ctx, i, close, base);
      else if (kind !== 'fn' && kind !== 'test' && kind !== 'prop') base.members = readOperations(ctx, i, close, base);
      break;
    }
    if (t.text === ';') {
      end = i;
      break;
    }
    if (OPEN.has(t.text) && t.kind === 'punct') {
      end = i = matching(tokens, i, limit);
      if (kind !== 'const') headEnd = i;
      continue;
    }
    // A declaration without a body ends where the next one starts.
    if (i > at && lineOf(source, t.start) !== lineOf(source, tokens[i - 1].end) && startsDecl(tokens, i)) break;
    end = i;
    if (kind !== 'const' || base.type === undefined) headEnd = i;
  }
  base.end = tokens[Math.max(end, at)].end;
  base.signature = squash(source.slice(tokens[headStart].start, tokens[Math.max(headEnd, headStart)].end));
  return { decl: base, next: Math.max(end + 1, at + 1) };
}

function startsDecl(tokens: Token[], i: number): boolean {
  const t = tokens[i];
  if (t.kind === 'attribute') return true;
  if (t.kind !== 'ident') return false;
  return DECL_WORDS.has(t.text) || t.text === 'pub' || t.text === 'priv' || t.text === 'namespace' || t.text === 'linear' || t.text === 'extern' || t.text === 'let';
}

/** The index after a type that starts at `at`. */
export function typeEnd(tokens: Token[], at: number, limit: number): number {
  let i = at;
  while (i < limit) {
    const t = tokens[i];
    if (t.kind === 'ident') {
      if (t.text === 'view' || t.text === 'mut' || t.text === 'move' || t.text === 'dyn' || t.text === 'fn') {
        i++;
        continue;
      }
      if (t.text === 'needs' || t.text === 'fails' || t.text === 'from' || t.text === 'where' || t.text === 'requires' || t.text === 'ensures') return i;
      i = readPath(tokens, i, limit).next;
      if (tokens[i]?.text === '<') i = skipAngles(tokens, i, limit);
    } else if (t.text === '(' || t.text === '[') {
      i = matching(tokens, i, limit) + 1;
    } else {
      return i;
    }
    if (tokens[i]?.text === '->') {
      i++;
      continue;
    }
    if (tokens[i]?.text === '(' && tokens[i - 1]?.text === 'fn') continue;
    return i;
  }
  return i;
}

function readParams(ctx: Context, from: number, to: number): Param[] {
  const { tokens, source } = ctx;
  const out: Param[] = [];
  let i = from;
  while (i < to) {
    let mode: string | undefined;
    while (tokens[i]?.kind === 'attribute') i++;
    while (i < to && (tokens[i].text === 'mut' || tokens[i].text === 'move')) mode = tokens[i++].text;
    const name = tokens[i];
    if (name?.kind === 'ident' && tokens[i + 1]?.text === ':') {
      const typeFrom = i + 2;
      const typeTo = Math.min(typeEnd(tokens, typeFrom, to), to);
      out.push({
        name: name.text, mode, start: name.start, end: name.end,
        type: squash(source.slice(tokens[typeFrom]?.start ?? name.end, tokens[Math.max(typeTo - 1, typeFrom)]?.end ?? name.end)),
      });
      i = typeTo;
    }
    i = nextComma(tokens, i, to) + 1;
  }
  return out;
}

/** The index of the next `,` outside brackets, or `limit`. */
export function nextComma(tokens: Token[], at: number, limit: number): number {
  let i = at;
  while (i < limit && tokens[i].text !== ',') {
    i = tokens[i].kind === 'punct' && OPEN.has(tokens[i].text) ? matching(tokens, i, limit) + 1 : i + 1;
  }
  return Math.min(i, limit);
}

function member(ctx: Context, kind: DeclKind, first: number, name: Token, parent: Decl, isPrivate: boolean): Decl {
  return {
    kind, name: `${parent.name}.${name.text}`, simple: name.text, owner: parent.name, namespace: parent.namespace,
    nameStart: name.start, nameEnd: name.end, start: ctx.tokens[first].start, end: name.end,
    signature: name.text, doc: docAbove(ctx, ctx.tokens[first].start), attributes: [], isPrivate, members: [],
  };
}

function readFields(ctx: Context, from: number, to: number, parent: Decl): Decl[] {
  const { tokens, source } = ctx;
  const out: Decl[] = [];
  let i = from;
  while (i < to) {
    const first = i;
    let isPrivate = false;
    while (i < to && (tokens[i].kind === 'attribute' || ((tokens[i].text === 'pub' || tokens[i].text === 'priv') && tokens[i + 1]?.text !== ':'))) {
      if (tokens[i].text === 'priv') isPrivate = true;
      const attribute = tokens[i].kind === 'attribute';
      i++;
      if (attribute && tokens[i]?.text === '(') i = matching(tokens, i, to) + 1;
    }
    const name = tokens[i];
    if (name?.kind !== 'ident' || tokens[i + 1]?.text !== ':') {
      i++;
      continue;
    }
    const field = member(ctx, 'field', first, name, parent, isPrivate);
    const typeFrom = i + 2;
    i = Math.min(typeEnd(tokens, typeFrom, to), to);
    field.type = squash(source.slice(tokens[typeFrom].start, tokens[Math.max(i - 1, typeFrom)].end));
    field.end = tokens[Math.max(i - 1, typeFrom)].end;
    field.signature = `${field.simple}: ${field.type}`;
    out.push(field);
    if (tokens[i]?.text === '=') {
      const line = lineOf(source, tokens[i].start);
      const defaultFrom = i + 1;
      i++;
      while (i < to && tokens[i].text !== ',' && (lineOf(source, tokens[i].start) === line || i === defaultFrom)) {
        i = OPEN.has(tokens[i].text) && tokens[i].kind === 'punct' ? matching(tokens, i, to) + 1 : i + 1;
      }
      field.end = tokens[i - 1].end;
      field.signature = squash(source.slice(name.start, field.end));
    }
  }
  return out;
}

function readVariants(ctx: Context, from: number, to: number, parent: Decl): Decl[] {
  const { tokens, source } = ctx;
  const out: Decl[] = [];
  let i = from;
  while (i < to) {
    const first = i;
    if (tokens[i].kind === 'attribute') {
      i++;
      if (tokens[i]?.text === '(') i = matching(tokens, i, to) + 1;
      continue;
    }
    if (tokens[i].kind !== 'ident') {
      i++;
      continue;
    }
    const variant = member(ctx, 'variant', first, tokens[i], parent, false);
    variant.type = parent.name;
    i++;
    if (tokens[i]?.text === '{' || tokens[i]?.text === '(') {
      const close = matching(tokens, i, to);
      if (tokens[i].text === '{') variant.members = readFields(ctx, i + 1, close, variant);
      variant.bodyStart = tokens[i].start;
      variant.bodyEnd = tokens[close].end;
      i = close + 1;
    }
    if (tokens[i]?.text === '=') i = nextComma(tokens, i, Math.min(to, i + 3));
    variant.end = tokens[i - 1].end;
    variant.signature = squash(source.slice(variant.nameStart, variant.end));
    out.push(variant);
  }
  return out;
}

function readOperations(ctx: Context, from: number, to: number, parent: Decl): Decl[] {
  const out: Decl[] = [];
  let i = from;
  while (i < to) {
    const got = readDecl(ctx, i, to, parent.namespace, parent.name);
    if (got) {
      out.push(got.decl);
      i = got.next;
    } else {
      i = ctx.tokens[i].text === '{' && ctx.tokens[i].kind === 'punct' ? matching(ctx.tokens, i, to) + 1 : i + 1;
    }
  }
  return out;
}

export function* walk(decls: Decl[]): Generator<Decl> {
  for (const d of decls) {
    yield d;
    yield* walk(d.members);
  }
}
