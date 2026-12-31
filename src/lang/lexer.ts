/** A small, error-tolerant lexer for Blood. Offsets are UTF-16, the same as VS Code's. */

export type TokenKind = 'ident' | 'number' | 'string' | 'char' | 'comment' | 'doc' | 'attribute' | 'punct';

export interface Token {
  kind: TokenKind;
  text: string;
  start: number;
  end: number;
  /** True for a name inside a string: `$name` or `${expr}`. */
  interpolated?: boolean;
}

const IDENT_START = /[A-Za-z_]/;
const IDENT = /[A-Za-z0-9_]/;
const DIGIT = /[0-9]/;
const NEXT_DECL = /^(?:pub |priv |fn |struct |enum |test |namespace )/;
const PUNCT3 = new Set(['..=', '<<=', '>>=', '...']);
const PUNCT2 = new Set(['->', '=>', '==', '!=', '<=', '>=', '&&', '||', '??', '..', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '<<']);

export function tokenize(source: string): Token[] {
  const tokens: Token[] = [];
  lexRange(source, 0, source.length, tokens, false, false);
  return tokens;
}

/** Lex until `end`, or until the `}` that closes an interpolation. Returns the offset it stopped at. */
function lexRange(src: string, from: number, end: number, out: Token[], interpolated: boolean, untilBrace: boolean): number {
  let i = from;
  let depth = 0;
  const push = (kind: TokenKind, start: number, stop: number) => {
    out.push(interpolated
      ? { kind, text: src.slice(start, stop), start, end: stop, interpolated }
      : { kind, text: src.slice(start, stop), start, end: stop });
  };
  const lineEnd = (at: number) => {
    const n = src.indexOf('\n', at);
    return n < 0 || n > end ? end : n;
  };

  while (i < end) {
    const c = src[i];
    if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
      i++;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') {
      const stop = lineEnd(i);
      push(src[i + 2] === '/' && src[i + 3] !== '/' ? 'doc' : 'comment', i, stop);
      i = stop;
      continue;
    }
    if (c === '@' && IDENT_START.test(src[i + 1] ?? '')) {
      let j = i + 1;
      while (j < end && (IDENT.test(src[j]) || src[j] === '.')) j++;
      push('attribute', i, j);
      i = j;
      continue;
    }
    if (c === 'r') {
      const raw = /^r(#*)"/.exec(src.slice(i, i + 32));
      if (raw) {
        const close = '"' + raw[1];
        const at = src.indexOf(close, i + raw[0].length);
        const stop = at < 0 ? end : at + close.length;
        push('string', i, stop);
        i = stop;
        continue;
      }
      if (src[i + 1] === '#' && IDENT_START.test(src[i + 2] ?? '')) {
        let j = i + 2;
        while (j < end && IDENT.test(src[j])) j++;
        push('ident', i, j);
        i = j;
        continue;
      }
    }
    if (c === '"' || ((c === 'b' || c === 'c') && src[i + 1] === '"')) {
      i = lexString(src, i, end, out, interpolated);
      continue;
    }
    if (c === "'") {
      const m = /^'(?:\\(?:u\{[^}]*\}|x..|.)|[^\\'\n])'/su.exec(src.slice(i, i + 16));
      const stop = m ? i + m[0].length : i + 1;
      push(m ? 'char' : 'punct', i, stop);
      i = stop;
      continue;
    }
    if (IDENT_START.test(c)) {
      let j = i + 1;
      while (j < end && IDENT.test(src[j])) j++;
      push('ident', i, j);
      i = j;
      continue;
    }
    if (DIGIT.test(c)) {
      let j = i + 1;
      while (j < end && (IDENT.test(src[j]) ||
        (src[j] === '.' && DIGIT.test(src[j + 1] ?? '') && !src.slice(i, j).includes('.') && src[i - 1] !== '.'))) j++;
      push('number', i, j);
      i = j;
      continue;
    }
    if (untilBrace) {
      if (c === '{') depth++;
      if (c === '}' && depth-- === 0) return i;
    }
    const three = src.slice(i, i + 3);
    const two = three.slice(0, 2);
    const size = PUNCT3.has(three) ? 3 : PUNCT2.has(two) ? 2 : 1;
    push('punct', i, i + size);
    i += size;
  }
  return i;
}

function lexString(src: string, start: number, end: number, out: Token[], outer: boolean): number {
  const plain = src[start] !== '"';
  let i = plain ? start + 2 : start + 1;
  const block = !plain && src.startsWith('"""', start);
  if (block) i = start + 3;
  const token: Token = { kind: 'string', text: '', start, end };
  out.push(token);
  let firstLine = -1;
  let namesOnFirstLine = 0;
  while (i < end) {
    const c = src[i];
    if (c === '\\') {
      i += 2;
      continue;
    }
    if (block ? src.startsWith('"""', i) : c === '"') {
      i += block ? 3 : 1;
      break;
    }
    if (!block && c === '\n') {
      if (firstLine < 0) {
        firstLine = i;
        namesOnFirstLine = out.length;
      }
      // Strings may span lines. When one runs into a declaration, its closing quote isn't typed yet: end it on its own line.
      if (NEXT_DECL.test(src.slice(i + 1, i + 12))) {
        i = firstLine;
        out.length = namesOnFirstLine;
        break;
      }
    }
    if (!plain && c === '$') {
      if (src[i + 1] === '$') {
        i += 2;
        continue;
      }
      if (src[i + 1] === '{') {
        i = lexRange(src, i + 2, end, out, true, true) + 1;
        continue;
      }
      if (IDENT_START.test(src[i + 1] ?? '')) {
        let j = i + 2;
        while (j < end && IDENT.test(src[j])) j++;
        out.push({ kind: 'ident', text: src.slice(i + 1, j), start: i + 1, end: j, interpolated: true });
        i = j;
        continue;
      }
    }
    i++;
  }
  token.end = Math.min(i, end);
  token.text = src.slice(start, token.end);
  if (outer) token.interpolated = true;
  return token.end;
}

// The compiler reserves only these (compiler/syntax/parse/token/kinds.blood). `layer`, `type`, `from` and the rest are
// keywords where the grammar wants one and names everywhere else.
const RESERVED = new Set((
  'namespace priv fn struct enum const test requires ensures mut move let if else match loop for recur continue while return ' +
  'break region self Self true false'
).split(' '));

const CONTEXTUAL = new Set((
  'view assert fail try provide scope fork all race quote race_ok with_timeout dyn buf simd is as in where from needs fails catch extern ' +
  'service layer bundle default trait impl type linear defer copy errdefer shareable pub prop'
).split(' '));

export function isKeyword(word: string): boolean {
  return RESERVED.has(word);
}

/** Whether `t` is a value that a `.` or a bracket at `next` can belong to: `layer.x` and `x.is(..)`, but not `x is .None`. */
export function isOperand(t: Token, next: Token): boolean {
  if (t.kind !== 'ident') return false;
  return t.text === 'self' || (!RESERVED.has(t.text) && (!CONTEXTUAL.has(t.text) || t.end === next.start));
}

/** A name to rename to. Contextual keywords would work in most places, but not in all of them. */
export function isIdentifier(word: string): boolean {
  return /^(?:r#)?[A-Za-z_][A-Za-z0-9_]*$/.test(word) && !RESERVED.has(word) && !CONTEXTUAL.has(word) && word !== '_';
}
