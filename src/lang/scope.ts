import { Token, isKeyword } from './lexer';
import { Decl, ParsedFile, matching, squash, typeEnd } from './parser';

export interface Binding {
  name: string;
  /** The offsets of the name where it's introduced. */
  start: number;
  end: number;
  /** Where the name can be used. */
  scopeStart: number;
  scopeEnd: number;
  kind: 'parameter' | 'let' | 'for' | 'loop' | 'pattern';
  /** A written type. */
  type?: string;
  /** Token indices of the value a `let` binds or a `for` walks: [from, to). */
  init?: [number, number];
}

const OPENERS = new Set(['(', '[', '{']);
const CLOSERS = new Set([')', ']', '}']);
const CONTINUES = /^(?:[.+\-*/%&|^<>=!?]|\?\?|&&|\|\||[<>=!]=|\.\.=?|is|catch|else)$/;

const cache = new WeakMap<Decl, Map<string, Binding[]>>();

/** The first token whose end is after `offset`. */
export function tokenIndexAt(tokens: Token[], offset: number): number {
  let lo = 0;
  let hi = tokens.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (tokens[mid].start < offset) lo = mid + 1;
    else hi = mid;
  }
  // Names inside a string come after the string's own token, so look a little further back.
  return lo;
}

export function enclosingDecl(file: ParsedFile, offset: number): Decl | undefined {
  let lo = 0;
  let hi = file.decls.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const d = file.decls[mid];
    if (offset < d.start) hi = mid - 1;
    else if (offset > d.end) lo = mid + 1;
    else return d;
  }
  return undefined;
}

export function bindingsOf(file: ParsedFile, root: Decl): Map<string, Binding[]> {
  let got = cache.get(root);
  if (!got) {
    got = new Map();
    for (const b of collect(file, root)) {
      const list = got.get(b.name);
      if (list) list.push(b);
      else got.set(b.name, [b]);
    }
    cache.set(root, got);
  }
  return got;
}

export function lookupLocal(file: ParsedFile, name: string, offset: number): Binding | undefined {
  const root = enclosingDecl(file, offset);
  if (!root) return undefined;
  let best: Binding | undefined;
  for (const b of bindingsOf(file, root).get(name) ?? []) {
    if (b.start === offset) return b;
    if (b.scopeStart <= offset && offset < b.scopeEnd && (!best || b.start > best.start)) best = b;
  }
  return best;
}

export function localsAt(file: ParsedFile, offset: number): Binding[] {
  const root = enclosingDecl(file, offset);
  if (!root) return [];
  const out: Binding[] = [];
  for (const list of bindingsOf(file, root).values()) {
    let best: Binding | undefined;
    for (const b of list) if (b.scopeStart <= offset && offset <= b.scopeEnd && (!best || b.start > best.start)) best = b;
    if (best) out.push(best);
  }
  return out;
}

/** The index after the expression that starts at `at`: it ends with its line unless the next one continues it. */
export function expressionEnd(file: ParsedFile, at: number, limit: number): number {
  const { tokens, source } = file;
  let i = at;
  while (i < limit) {
    const t = tokens[i];
    if (t.kind === 'punct') {
      if (OPENERS.has(t.text)) {
        i = matching(tokens, i, limit) + 1;
        if (i < limit && breaks(source, tokens, i)) return i;
        continue;
      }
      if (CLOSERS.has(t.text) || t.text === ',' || t.text === ';') return i;
    }
    i++;
    if (i < limit && breaks(source, tokens, i)) return i;
  }
  return i;
}

function breaks(source: string, tokens: Token[], i: number): boolean {
  if (!source.slice(tokens[i - 1].end, tokens[i].start).includes('\n')) return false;
  // `.trim()` goes on with the line above; `.Some(x)` is a value of its own.
  const continues = CONTINUES.test(tokens[i].text) && !(tokens[i].text === '.' && /^(?:r#)?[A-Z]/.test(tokens[i + 1]?.text ?? ''));
  return !continues && !(tokens[i - 1].kind === 'punct' && CONTINUES.test(tokens[i - 1].text) && tokens[i - 1].text !== '?');
}

function collect(file: ParsedFile, root: Decl): Binding[] {
  const { tokens, source } = file;
  const out: Binding[] = [];
  const first = tokenIndexAt(tokens, root.start);
  let last = first;
  while (last < tokens.length && tokens[last].start < root.end) last++;

  const addParams = (decl: Decl) => {
    for (const p of decl.params ?? []) {
      out.push({ name: p.name, start: p.start, end: p.end, scopeStart: p.end, scopeEnd: decl.end, kind: 'parameter', type: p.type });
    }
    for (const m of decl.members) if (m.params) addParams(m);
  };
  addParams(root);
  if (root.bodyStart === undefined || root.kind === 'struct' || root.kind === 'enum') return out;

  // Where each token's innermost `{ }` closes.
  const blockEnd: number[] = [];
  const blockOpen: number[] = [];
  const stack: [number, number][] = [];
  for (let i = first; i < last; i++) {
    const t = tokens[i];
    while (stack.length && i > stack[stack.length - 1][1]) stack.pop();
    blockOpen[i] = stack.length ? stack[stack.length - 1][0] : first;
    blockEnd[i] = stack.length ? tokens[stack[stack.length - 1][1]].start : root.end;
    if (t.kind === 'punct' && t.text === '{') stack.push([i, matching(tokens, i, last)]);
  }

  const add = (names: Token[], kind: Binding['kind'], scopeStart: number, scopeEnd: number, extra: Partial<Binding> = {}) => {
    for (const n of names) out.push({ name: n.text, start: n.start, end: n.end, scopeStart, scopeEnd, kind, ...extra });
  };

  for (let i = tokenIndexAt(tokens, root.bodyStart); i < last; i++) {
    const t = tokens[i];
    // `x.is(..)` and `x.loop(..)` are members.
    if (t.kind === 'ident' && tokens[i - 1]?.text === '.') continue;
    if (t.kind === 'ident' && t.text === 'let') {
      const from = tokens[i + 1]?.text === 'assert' && !/^[=:]$/.test(tokens[i + 2]?.text ?? '') ? i + 2 : i + 1;
      let to = from;
      while (to < last && tokens[to].text !== '=' && tokens[to].text !== ':' && !(to > from && breaks(source, tokens, to))) {
        to = tokens[to].kind === 'punct' && OPENERS.has(tokens[to].text) ? matching(tokens, to, last) + 1 : to + 1;
      }
      const names = patternNames(tokens, from, to);
      let type: string | undefined;
      if (tokens[to]?.text === ':') {
        const typeTo = typeEnd(tokens, to + 1, last);
        type = squash(source.slice(tokens[to + 1]?.start ?? 0, tokens[typeTo - 1]?.end ?? 0));
        to = typeTo;
      }
      let init: [number, number] | undefined;
      let visible = tokens[Math.max(to - 1, i)].end;
      if (tokens[to]?.text === '=') {
        const end = expressionEnd(file, to + 1, last);
        init = [to + 1, end];
        visible = tokens[Math.max(end - 1, to)].end;
      }
      const single = names.length === 1 && to >= from && tokens[from] === names[0];
      add(names, 'let', visible, blockEnd[i], single ? { type, init } : {});
    } else if (t.kind === 'ident' && t.text === 'for') {
      let inAt = i + 1;
      while (inAt < last && tokens[inAt].text !== 'in' && tokens[inAt].text !== '{') inAt++;
      if (tokens[inAt]?.text !== 'in') continue;
      let open = inAt + 1;
      while (open < last && tokens[open].text !== '{') {
        open = tokens[open].text === '(' || tokens[open].text === '[' ? matching(tokens, open, last) + 1 : open + 1;
      }
      const names = patternNames(tokens, i + 1, inAt);
      add(names, 'for', tokens[open]?.start ?? t.end, tokens[matching(tokens, open, last)]?.end ?? blockEnd[i],
        names.length === 1 && inAt === i + 2 ? { init: [inAt + 1, open] } : {});
    } else if (t.kind === 'ident' && t.text === 'loop' && tokens[i + 1]?.text === '(') {
      const close = matching(tokens, i + 1, last);
      const end = tokens[matching(tokens, close + 1, last)]?.end ?? blockEnd[i];
      for (let j = i + 2; j < close; j++) {
        if (tokens[j].kind === 'ident' && (tokens[j + 1]?.text === ':' || tokens[j + 1]?.text === '=')) {
          const hasType = tokens[j + 1].text === ':';
          const typeTo = hasType ? typeEnd(tokens, j + 2, close) : j + 1;
          const type = hasType ? squash(source.slice(tokens[j + 2].start, tokens[typeTo - 1].end)) : undefined;
          add([tokens[j]], 'loop', tokens[j].end, end, { type, init: [typeTo + 1, expressionEnd(file, typeTo + 1, close)] });
          j = typeTo;
        }
        while (j < close && tokens[j].text !== ',') {
          j = tokens[j].kind === 'punct' && OPENERS.has(tokens[j].text) ? matching(tokens, j, close) + 1 : j + 1;
        }
      }
    } else if (t.kind === 'ident' && t.text === 'is') {
      let to = i + 1;
      while (to < last && !breaks(source, tokens, to)) {
        const x = tokens[to].text;
        if (tokens[to].kind === 'punct') {
          if (x === '(' || x === '[') {
            to = matching(tokens, to, last) + 1;
            continue;
          }
          if (x === '{') {
            const close = matching(tokens, to, last);
            const after = tokens[close + 1]?.text;
            if (after !== '{' && after !== '&&' && after !== '||' && after !== '|') break;
            to = close + 1;
            continue;
          }
          if (x !== '.' && x !== '|') break;
        } else if (x === 'else') {
          break;
        }
        to++;
      }
      add(patternNames(tokens, i + 1, to), 'pattern', t.end, blockEnd[i]);
    } else if (t.kind === 'punct' && t.text === '=>') {
      const from = patternStart(source, tokens, i, first);
      let end = i + 1;
      while (end < last && tokens[end].text !== '=>' && !(tokens[end].kind === 'punct' && CLOSERS.has(tokens[end].text))) {
        end = tokens[end].kind === 'punct' && OPENERS.has(tokens[end].text) ? matching(tokens, end, last) + 1 : end + 1;
      }
      const scopeEnd = tokens[end]?.text === '=>' ? tokens[patternStart(source, tokens, end, i)].start : tokens[end]?.start ?? blockEnd[i];
      const names = patternNames(tokens, from, i);
      for (const n of names) {
        const at = tokenIndexAt(tokens, n.start);
        const typed = tokens[at + 1]?.text === ':';
        const type = typed ? squash(source.slice(tokens[at + 2].start, tokens[typeEnd(tokens, at + 2, i) - 1].end)) : undefined;
        add([n], 'pattern', n.end, scopeEnd, { type });
      }
    }
  }
  return out;
}

/** The first token of the pattern or parameter list that ends at the `=>` at `arrow`. */
function patternStart(source: string, tokens: Token[], arrow: number, floor: number): number {
  let i = arrow - 1;
  while (i > floor) {
    const t = tokens[i];
    // Before looking at `t`: it may close the body of the arm above.
    if (source.slice(tokens[i].end, tokens[i + 1].start).includes('\n') && tokens[i].text !== '|' && tokens[i + 1].text !== '|') return i + 1;
    if (t.kind === 'punct') {
      if (CLOSERS.has(t.text)) {
        let depth = 0;
        for (; i > floor; i--) {
          if (tokens[i].kind !== 'punct') continue;
          if (CLOSERS.has(tokens[i].text)) depth++;
          else if (OPENERS.has(tokens[i].text) && --depth === 0) break;
        }
      } else if (OPENERS.has(t.text)) {
        return i + 1;
      } else if (t.text === ',') {
        // `{ a, b => ... }` is a closure with two parameters.
        let j = i;
        while (j > floor && (tokens[j].kind === 'ident' || tokens[j].text === ',')) j--;
        return tokens[j].text === '{' && !source.slice(tokens[j].end, t.end).includes('\n') ? j + 1 : i + 1;
      }
    }
    i--;
  }
  return i + 1;
}

/** The names a pattern binds. */
export function patternNames(tokens: Token[], from: number, to: number): Token[] {
  const out: Token[] = [];
  const stack: string[] = [];
  for (let i = from; i < to; i++) {
    const t = tokens[i];
    if (t.kind === 'punct') {
      if (OPENERS.has(t.text)) stack.push(t.text);
      else if (CLOSERS.has(t.text)) stack.pop();
      else if (t.text === '->') break;
      continue;
    }
    if (t.kind !== 'ident') continue;
    if (t.text === 'if') break;
    if (isKeyword(t.text) || t.text === '_') continue;
    const prev = i > from ? tokens[i - 1].text : '';
    const next = i + 1 < to ? tokens[i + 1].text : '';
    if (prev === '.' || next === '.' || next === '(' || next === '{' || next === '<') continue;
    if (next === ':') {
      if (stack[stack.length - 1] === '{') continue;
      out.push(t);
      i = typeEnd(tokens, i + 2, to) - 1;
      continue;
    }
    if (/^[A-Z]/.test(t.text)) continue;
    out.push(t);
  }
  return out;
}
