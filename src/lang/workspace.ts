import { Token, isIdentifier, isKeyword, isOperand } from './lexer';
import { Decl, Param, ParsedFile, matching, parse, walk } from './parser';
import { Binding, enclosingDecl, expressionEnd, localsAt, lookupLocal, tokenIndexAt } from './scope';

export interface SourceFile {
  /** A key the editor side picks: a URI. */
  id: string;
  parsed: ParsedFile;
  /** Dependencies and the standard library: used for lookups, never edited. */
  library: boolean;
}

export interface Located {
  file: SourceFile;
  decl: Decl;
}

export type Target =
  | { kind: 'local'; file: SourceFile; binding: Binding }
  | { kind: 'decls'; decls: Located[]; certain: boolean };

export interface Reference {
  file: SourceFile;
  start: number;
  end: number;
  /** False when several declarations could be meant and nothing here decides between them. */
  certain: boolean;
  isDeclaration: boolean;
  /** `Row { x }`: the name is both the field and the value. */
  shorthand: boolean;
}

export interface Edit {
  file: SourceFile;
  start: number;
  end: number;
  text: string;
}

export interface Rename {
  edits: Edit[];
  /** How many uses of the same name were left alone because what they mean isn't clear. The compiler can tell. */
  unsure: number;
}

export interface Completion {
  label: string;
  kind: Decl['kind'] | 'local' | 'keyword' | 'namespace';
  detail?: string;
  doc?: string;
  /** Text with `$1` placeholders. */
  snippet?: string;
  rank: number;
}

export interface SignatureInfo {
  label: string;
  doc: string;
  params: string[];
  active: number;
}

export interface TypeHint {
  offset: number;
  type: string;
}

interface Expr {
  type?: string;
  /** Set when the expression names a type or namespace, not a value. */
  path?: string;
  first: number;
}

const PRELUDE_TYPES = ['Vec', 'Option', 'Result', 'Map', 'Set', 'Box', 'Ordering', 'NotFound', 'bool', 'str', 'u8', 'u16', 'u32', 'u64', 'i8', 'i16', 'i32', 'i64', 'f32', 'f64'];
const KEYWORD_COMPLETIONS = ['let', 'if', 'else', 'match', 'for', 'while', 'loop', 'return', 'break', 'continue', 'try', 'catch', 'defer', 'provide', 'assert', 'fail', 'pub', 'priv', 'fn', 'struct', 'enum', 'trait', 'impl', 'service', 'layer', 'const', 'test', 'needs', 'fails', 'requires', 'ensures', 'mut', 'move', 'view', 'in', 'is', 'true', 'false'];

export const plain = (name: string) => name.startsWith('r#') ? name.slice(2) : name;

/** `view Vec<Foo>` is `Vec`; `[u8]` is `[]`. */
export function baseType(type: string | undefined): string {
  let t = (type ?? '').trim().replace(/^(?:(?:view|mut|move|dyn)\s+)+/, '');
  if (t.startsWith('[')) return '[]';
  if (t.startsWith('(') || t.includes('->')) return '';
  t = t.replace(/<.*$/s, '');
  return t;
}

export function typeArgs(type: string | undefined): string[] {
  const t = (type ?? '').trim();
  const open = t.indexOf('<');
  if (open < 0 || !t.endsWith('>')) return [];
  const out: string[] = [];
  let depth = 0;
  let from = open + 1;
  for (let i = open + 1; i < t.length; i++) {
    const c = t[i];
    if (c === '<' || c === '(' || c === '[' || c === '{') depth++;
    else if (((c === '>' && t[i - 1] !== '-') || c === ')' || c === ']' || c === '}') && depth-- === 0) {
      out.push(t.slice(from, i).trim());
      break;
    } else if (c === ',' && depth === 0) {
      out.push(t.slice(from, i).trim());
      from = i + 1;
    }
  }
  return out;
}

export function elementType(type: string | undefined): string | undefined {
  const t = (type ?? '').trim().replace(/^(?:(?:view|mut|move)\s+)+/, '');
  if (t.startsWith('[')) return t.slice(1, -1).split(';')[0].trim();
  return /^(?:std\.)?(?:Vec|Set|buf)</.test(t) ? typeArgs(t)[0] : undefined;
}

export class BloodWorkspace {
  readonly files = new Map<string, SourceFile>();
  private bySimple = new Map<string, Located[]>();
  private byQualified = new Map<string, Located[]>();
  private methods = new Map<string, Located[]>();
  private namespaces = new Set<string>();
  private stale = true;

  set(id: string, source: string, library = false): SourceFile {
    const old = this.files.get(id);
    if (old && old.parsed.source === source && old.library === library) return old;
    const file: SourceFile = { id, parsed: parse(source), library };
    this.files.set(id, file);
    this.stale = true;
    return file;
  }

  delete(id: string): void {
    if (this.files.delete(id)) this.stale = true;
  }

  private refresh(): void {
    if (!this.stale) return;
    this.stale = false;
    this.bySimple = new Map();
    this.byQualified = new Map();
    this.methods = new Map();
    this.namespaces = new Set();
    const put = (map: Map<string, Located[]>, key: string, value: Located) => {
      const list = map.get(key);
      if (list) list.push(value);
      else map.set(key, [value]);
    };
    for (const file of this.files.values()) {
      for (const decl of walk(file.parsed.decls)) {
        if (decl.kind === 'test' || decl.kind === 'prop') continue;
        const found = { file, decl };
        // An `impl` names a trait that's declared elsewhere.
        if (decl.kind !== 'impl') {
          put(this.bySimple, plain(decl.simple), found);
          const name = qualified(decl);
          put(this.byQualified, name, found);
          if ((decl.kind === 'fn' || decl.kind === 'operation') && decl.params?.length && decl.owner) {
            put(this.methods, name.slice(0, -plain(decl.simple).length - 1), found);
          }
        }
        for (let ns = decl.namespace; ns; ns = ns.slice(0, Math.max(0, ns.lastIndexOf('.')))) this.namespaces.add(ns);
      }
    }
  }

  named(simple: string): Located[] {
    this.refresh();
    return this.bySimple.get(plain(simple)) ?? [];
  }

  resolvePath(path: string, namespace: string, file?: SourceFile): Located[] {
    this.refresh();
    const clean = path.replace(/r#/g, '');
    for (let ns = namespace; ; ns = ns.slice(0, Math.max(0, ns.lastIndexOf('.')))) {
      const got = this.byQualified.get(ns ? `${ns}.${clean}` : clean);
      if (got) {
        // A private name in this file wins over one of the same name elsewhere.
        const here = got.filter((g) => g.file === file);
        return here.length ? here : got;
      }
      if (!ns) break;
    }
    return this.byQualified.get(`std.${clean}`) ?? [];
  }

  /** The type a written type names. */
  typeDecl(type: string | undefined, namespace: string): Located | undefined {
    const base = baseType(type);
    if (!base || base === '[]') return undefined;
    return this.resolvePath(base, namespace).find(({ decl }) => /^(struct|enum|type|trait|service)$/.test(decl.kind));
  }

  members(type: string | undefined, namespace: string): Located[] {
    const target = this.typeDecl(type, namespace);
    const out: Located[] = target ? target.decl.members.filter((m) => m.kind === 'field').map((decl) => ({ file: target.file, decl })) : [];
    const own = target ? qualified(target.decl) : baseType(type);
    if (!own) return out;
    this.refresh();
    const seen = new Set<string>();
    for (const found of this.methodsByReceiver(own)) {
      if (found.file.library && found.decl.isPrivate) continue;
      if (seen.has(found.decl.simple)) continue;
      seen.add(found.decl.simple);
      out.push(found);
    }
    return out;
  }

  private methodsByReceiver(own: string): Located[] {
    if (own.includes('.')) return (this.methods.get(own) ?? []).filter(({ decl }) => sameType(decl.params![0].type, own));
    const home = own === 'str' ? 'std.text' : own === '[]' ? 'std.slice' : `std.${own}`;
    return [...this.methods.get(home) ?? [], ...this.methods.get(own) ?? []].filter(({ decl }) => baseType(decl.params![0].type) === own);
  }

  /** What the name at `offset` refers to. */
  targetAt(file: SourceFile, offset: number): Target | undefined {
    const i = this.nameIndex(file, offset);
    return i < 0 ? undefined : this.targetOf(file, i);
  }

  nameIndex(file: SourceFile, offset: number): number {
    const { tokens } = file.parsed;
    let i = tokenIndexAt(tokens, offset);
    if (tokens[i]?.start === offset && tokens[i].kind === 'ident') return i;
    for (i = i - 1; i >= 0; i--) {
      const t = tokens[i];
      if (t.kind === 'ident' && t.start <= offset && offset <= t.end) return isKeyword(t.text) && t.text !== 'self' ? -1 : i;
      if (t.end < offset) return -1;
    }
    return -1;
  }

  targetOf(file: SourceFile, i: number): Target | undefined {
    const { tokens, decls: _ } = file.parsed;
    const t = tokens[i];
    if (!t || t.kind !== 'ident' || (isKeyword(t.text) && t.text !== 'self')) return undefined;
    const root = enclosingDecl(file.parsed, t.start);
    const namespace = root?.namespace ?? '';
    const own = root && declaredAt(root, t.start);
    if (own && own.kind !== 'impl') return { kind: 'decls', decls: [{ file, decl: own }], certain: true };

    if (tokens[i - 1]?.text !== '.') {
      const label = this.labelTarget(file, i, namespace);
      if (label) return label;
      const binding = lookupLocal(file.parsed, t.text, t.start);
      // In `noise.Noise { seed: seed }` the first `seed` is a field, also when nothing here knows the struct.
      const isLabel = tokens[i + 1]?.text === ':' && !t.interpolated && binding?.start !== t.start;
      if (binding && !isLabel) return { kind: 'local', file, binding };
      // A function has no members, so in `noise.Noise` a function `noise` isn't meant but a package.
      const found = this.resolvePath(t.text, namespace, file).filter(({ decl }) => decl.kind !== 'fn' || tokens[i + 1]?.text !== '.');
      if (found.length) return { kind: 'decls', decls: found, certain: true };
      return undefined;
    }

    if (isLeading(file, i - 1)) {
      const variants = this.named(t.text).filter(({ decl }) => decl.kind === 'variant' || decl.kind === 'const' || decl.kind === 'fn');
      const expected = this.expectedType(file, i - 1, namespace);
      const enumDecl = this.typeDecl(expected, namespace);
      if (enumDecl) {
        const exact = variants.filter(({ decl }) => qualified(decl) === `${qualified(enumDecl.decl)}.${plain(t.text)}`);
        if (exact.length) return { kind: 'decls', decls: exact, certain: true };
      }
      return variants.length ? { kind: 'decls', decls: variants, certain: false } : undefined;
    }

    const receiver = this.exprEndingAt(file, i - 2, namespace);
    if (receiver.path) {
      const found = this.resolvePath(`${receiver.path}.${t.text}`, namespace, file);
      return found.length ? { kind: 'decls', decls: found, certain: true } : undefined;
    }
    if (receiver.type) {
      const found = this.members(receiver.type, namespace).filter(({ decl }) => plain(decl.simple) === plain(t.text));
      if (found.length) {
        // `a.b(..)` calls a method; `a.b` reads a field.
        const call = tokens[i + 1]?.text === '(' || tokens[i + 1]?.text === '<';
        const preferred = found.filter(({ decl }) => (decl.kind === 'field') !== call);
        return { kind: 'decls', decls: preferred.length ? preferred : found, certain: true };
      }
      if (this.typeDecl(receiver.type, namespace) || /^(?:str|bool|\[\]|[uif]\d+)$/.test(baseType(receiver.type))) {
        // It may come from a trait the type implements.
        const operations = this.named(t.text).filter(({ decl }) => decl.kind === 'operation');
        return operations.length ? { kind: 'decls', decls: operations, certain: false } : undefined;
      }
    }
    const guesses = this.named(t.text).filter(({ file: f, decl }) => !f.library &&
      (decl.kind === 'field' || decl.kind === 'operation' || (decl.kind === 'fn' && decl.owner && decl.params?.length)));
    return guesses.length ? { kind: 'decls', decls: guesses, certain: false } : undefined;
  }

  /** `Row { x: 1 }` and `Row { x, .. }`: the field a label names. */
  private labelTarget(file: SourceFile, i: number, namespace: string): Target | undefined {
    const { tokens } = file.parsed;
    const next = tokens[i + 1]?.text;
    const prev = tokens[i - 1]?.text;
    if (next !== ':' || (prev !== '{' && prev !== ',' && !newLine(file, i))) return undefined;
    const open = openerOf(tokens, i);
    if (open < 0 || tokens[open].text !== '{') return undefined;
    const owner = this.literalOwner(file, open, namespace);
    if (!owner) {
      if (tokens[open - 1]?.text !== '.' && tokens[open - 1]?.kind !== 'ident') return undefined;
      if (lookupLocal(file.parsed, tokens[i].text, tokens[i].start)?.start === tokens[i].start) return undefined;
      const guesses = this.named(tokens[i].text).filter(({ decl }) => decl.kind === 'field');
      return guesses.length ? { kind: 'decls', decls: guesses, certain: false } : undefined;
    }
    const decl = owner.decl.members.find((m) => plain(m.simple) === plain(tokens[i].text));
    return decl && { kind: 'decls', decls: [{ file: owner.file, decl }], certain: true };
  }

  /** The struct or variant whose braces open at `open`. */
  private literalOwner(file: SourceFile, open: number, namespace: string): Located | undefined {
    const { tokens } = file.parsed;
    let j = open - 1;
    if (tokens[j]?.text === '.') return this.typeDecl(this.expectedType(file, j, namespace), namespace);
    if (tokens[j]?.text === '>') {
      let depth = 0;
      for (; j >= 0; j--) {
        if (tokens[j].text === '>') depth++;
        else if (tokens[j].text === '<' && --depth === 0) break;
      }
      j--;
    }
    if (tokens[j]?.kind !== 'ident' || !/^(?:r#)?[A-Z]/.test(tokens[j].text)) return undefined;
    const target = this.targetOf(file, j);
    if (target?.kind !== 'decls' || !target.certain) return undefined;
    return target.decls.find(({ decl }) => decl.kind === 'struct' || decl.kind === 'variant');
  }

  /** The type an expression that starts at `at` should have, from what's around it. */
  private expectedType(file: SourceFile, at: number, namespace: string): string | undefined {
    const { tokens, source } = file.parsed;
    const prev = tokens[at - 1];
    if (!prev) return undefined;
    if (prev.text === ':' && tokens[at - 2]?.kind === 'ident') {
      const target = this.labelTarget(file, at - 2, namespace);
      return target?.kind === 'decls' && target.certain ? target.decls[0].decl.type : undefined;
    }
    if (prev.text === '==' || prev.text === '!=' || prev.text === 'is' || prev.text === '|') {
      let end = at - 2;
      if (prev.text === '|') {
        while (end > 0 && tokens[end].text !== 'is' && tokens[end].text !== '{' && tokens[end].text !== '=>') end--;
        if (tokens[end].text !== 'is') return this.matchedType(file, at, namespace);
        end--;
      }
      return this.exprEndingAt(file, end, namespace).type;
    }
    if (prev.text === '=') {
      let j = at - 2;
      if (tokens[j]?.kind === 'ident') {
        const left = this.exprEndingAt(file, j, namespace).type;
        if (left) return left;
      }
      // `let x: T = .V`
      while (j > 0 && tokens[j].text !== ':' && tokens[j].text !== 'let' && !newLine(file, j)) j--;
      if (tokens[j].text === ':') return source.slice(tokens[j].end, tokens[at - 2].end).trim();
      return undefined;
    }
    if (prev.text === 'return') return enclosingDecl(file.parsed, prev.start)?.returns;
    // A comma can also end the `match` arm above.
    if (prev.text === '(' || (prev.text === ',' && matchHead(tokens, openerOf(tokens, at)) < 0)) {
      const call = this.callAt(file, prev.end, namespace);
      return call?.param?.type;
    }
    // The value of an arm has the type of the whole `match`, not of what's matched.
    if (prev.text === '=>') {
      const head = matchHead(tokens, openerOf(tokens, at));
      return head < 0 ? undefined : this.expectedType(file, head, namespace);
    }
    const matched = this.matchedType(file, at, namespace);
    if (matched) return matched;
    // The last value of a function, or of an arm's block.
    const open = openerOf(tokens, at);
    if (open < 1 || tokens[open].text !== '{' || matchHead(tokens, open) >= 0) return undefined;
    if (tokens[open - 1].text === '=>') return this.expectedType(file, open, namespace);
    const branch = ifHead(tokens, open);
    if (branch >= 0) return this.expectedType(file, branch, namespace);
    const root = enclosingDecl(file.parsed, tokens[at].start);
    return root?.kind === 'fn' && root.bodyStart !== undefined && tokenIndexAt(tokens, root.bodyStart) === open ? root.returns : undefined;
  }

  /** For a pattern in a `match` arm: the type of what's matched. */
  private matchedType(file: SourceFile, at: number, namespace: string): string | undefined {
    const { tokens } = file.parsed;
    const open = openerOf(tokens, at);
    const head = matchHead(tokens, open);
    if (head < 0) return undefined;
    const e = this.exprEndingAt(file, open - 1, namespace);
    return e.first === head + 1 ? e.type : undefined;
  }

  /** The type of the postfix expression whose last token is `end`. */
  exprEndingAt(file: SourceFile, end: number, namespace: string, depth = 0): Expr {
    const { tokens, source } = file.parsed;
    const t = tokens[end];
    if (!t || depth > 24) return { first: end };
    if (t.kind === 'string') return { type: 'str', first: end };
    if (t.kind === 'char') return { type: 'std.text.Char', first: end };
    if (t.kind === 'number') {
      const suffix = /[uif]\d+$/.exec(t.text);
      return { type: suffix && !t.text.startsWith('0x') ? suffix[0] : undefined, first: end };
    }
    if (t.text === '?') return this.exprEndingAt(file, end - 1, namespace, depth + 1);
    if (t.text === ')' || t.text === ']' || t.text === '}') {
      const open = openerBefore(tokens, end);
      if (open < 0) return { first: end };
      const calleeEnd = beforeTypeArgs(tokens, open - 1);
      const callee = tokens[calleeEnd];
      if (t.text === '}') {
        // `Row { .. }`
        if (callee?.kind === 'ident' && /^[A-Z]/.test(callee.text)) {
          const e = this.exprEndingAt(file, calleeEnd, namespace, depth + 1);
          if (e.path) {
            const found = this.resolvePath(e.path, namespace, file)[0]?.decl;
            return { type: found?.kind === 'variant' ? found.owner : source.slice(tokens[e.first].start, tokens[open - 1].end), first: e.first };
          }
        }
        return { first: open };
      }
      if (t.text === ']') {
        if (callee && !newLine(file, open) && (isOperand(callee, tokens[open]) || callee.text === ')' || callee.text === ']')) {
          const e = this.exprEndingAt(file, open - 1, namespace, depth + 1);
          const range = tokens.slice(open + 1, end).some((x) => x.text === '..' || x.text === '..=');
          return { type: range ? e.type : baseType(e.type) === 'Map' ? typeArgs(e.type)[1] : elementType(e.type), first: e.first };
        }
        return { first: open };
      }
      if (callee && isOperand(callee, tokens[calleeEnd + 1]) && callee.end <= tokens[open].start && !newLine(file, open)) {
        const start = this.exprEndingAt(file, calleeEnd, namespace, depth + 1).first;
        const target = this.targetOf(file, calleeEnd);
        if (target?.kind === 'decls' && target.certain) {
          const { decl } = target.decls[0];
          const explicit = calleeEnd < open - 1 ? source.slice(tokens[calleeEnd + 1].start, tokens[open - 1].end) : '';
          return { type: this.absolute(decl.kind === 'variant' ? decl.owner : returned(decl, explicit), target.decls[0]), first: start };
        }
        if (callee.text === 'clone' || callee.text === 'to_owned') {
          return { type: this.exprEndingAt(file, calleeEnd - 2, namespace, depth + 1).type, first: start };
        }
        const conversion = /^to_([uif]\d+)$/.exec(callee.text);
        return { type: conversion?.[1], first: start };
      }
      if (open + 1 < end && !tokens.slice(open + 1, end).some((x) => x.text === ',')) {
        const inner = this.exprEndingAt(file, end - 1, namespace, depth + 1);
        return { type: inner.first === open + 1 ? inner.type : undefined, first: open };
      }
      return { first: open };
    }
    if (t.kind !== 'ident' || (isKeyword(t.text) && t.text !== 'self')) return { first: end };

    // Walk back over `a.b.c` to the first name.
    const dotted = tokens[end - 1]?.text === '.';
    if (!dotted) {
      const binding = lookupLocal(file.parsed, t.text, t.start);
      if (binding) return { type: this.bindingType(file, binding, namespace, depth + 1), first: end };
      const found = this.resolvePath(t.text, namespace, file)[0];
      if (found?.decl.kind === 'const') return { type: this.absolute(found.decl.type, found), first: end };
      return { path: t.text, first: end };
    }
    if (isLeading(file, end - 1)) return { first: end - 1 };
    const receiver = this.exprEndingAt(file, end - 2, namespace, depth + 1);
    if (receiver.path) {
      const path = `${receiver.path}.${t.text}`;
      const found = this.resolvePath(path, namespace, file)[0];
      if (found?.decl.kind === 'const') return { type: this.absolute(found.decl.type, found), first: receiver.first };
      if (found?.decl.kind === 'variant') return { type: this.absolute(found.decl.owner, found), first: receiver.first, path };
      return { path, first: receiver.first };
    }
    const member = this.members(receiver.type, namespace).find(({ decl }) => plain(decl.simple) === plain(t.text) && decl.kind === 'field');
    return { type: member && this.absolute(member.decl.type, member), first: receiver.first };
  }

  /** Qualify a type written in another namespace, so that it can be looked up from here. */
  private absolute(type: string | undefined, from: Located): string | undefined {
    if (!type) return undefined;
    const base = baseType(type);
    if (!base || base === '[]') return type;
    const target = this.typeDecl(base, from.decl.namespace);
    return target ? type.replace(base, qualified(target.decl)) : type;
  }

  bindingType(file: SourceFile, b: Binding, namespace: string, depth = 0): string | undefined {
    if (b.type) return b.type;
    if (!b.init || depth > 24) return undefined;
    const [from, to] = b.init;
    let first = from;
    const { tokens } = file.parsed;
    if (b.kind === 'for') {
      if (tokens[first]?.text === 'mut' || tokens[first]?.text === 'move') first++;
      if (tokens.slice(first, to).some((t) => t.text === '..' || t.text === '..=')) return undefined;
    }
    const e = this.exprEndingAt(file, to - 1, namespace, depth + 1);
    if (e.first !== first) return undefined;
    return b.kind === 'for' ? elementType(e.type) : e.type;
  }

  /** With `unresolved`, uses that could be of this name but can't be resolved are in the result too, as uncertain. */
  references(target: Target, unresolved = false): Reference[] {
    const out: Reference[] = [];
    if (target.kind === 'local') {
      const { file, binding } = target;
      const { tokens } = file.parsed;
      const root = enclosingDecl(file.parsed, binding.start);
      if (!root) return out;
      for (let i = tokenIndexAt(tokens, root.start); i < tokens.length && tokens[i].start < root.end; i++) {
        if (tokens[i].kind !== 'ident' || tokens[i].text !== binding.name) continue;
        const got = this.targetOf(file, i);
        if (got?.kind === 'local' && got.binding === binding) {
          out.push({
            file, start: tokens[i].start, end: tokens[i].end, certain: true,
            isDeclaration: tokens[i].start === binding.start, shorthand: isShorthand(file, i),
          });
        }
      }
      return out;
    }
    const wanted = new Set(target.decls.map(({ decl }) => decl));
    const name = plain(target.decls[0].decl.simple);
    const isField = target.decls.some(({ decl }) => decl.kind === 'field');
    for (const file of this.files.values()) {
      if (file.library || !file.parsed.source.includes(name)) continue;
      const { tokens } = file.parsed;
      for (let i = 0; i < tokens.length; i++) {
        const t = tokens[i];
        if (t.kind !== 'ident' || plain(t.text) !== name) continue;
        const got = this.targetOf(file, i);
        if (isField && got?.kind === 'local' && isShorthand(file, i)) {
          const open = openerOf(tokens, i);
          const owner = open < 0 ? undefined : this.literalOwner(file, open, enclosingDecl(file.parsed, t.start)?.namespace ?? '');
          if (owner?.decl.members.some((m) => wanted.has(m))) {
            out.push({ file, start: t.start, end: t.end, certain: true, isDeclaration: false, shorthand: true });
          } else if (!owner && unresolved) {
            out.push({ file, start: t.start, end: t.end, certain: false, isDeclaration: false, shorthand: true });
          }
          continue;
        }
        if (!got && unresolved && this.couldBeMember(file, i, target)) {
          out.push({ file, start: t.start, end: t.end, certain: false, isDeclaration: false, shorthand: false });
          continue;
        }
        if (got?.kind !== 'decls' || !got.decls.some(({ decl }) => wanted.has(decl))) continue;
        out.push({
          file, start: t.start, end: t.end, certain: got.certain, shorthand: false,
          isDeclaration: got.decls.some(({ decl }) => decl.nameStart === t.start && got.decls[0].file === file),
        });
      }
    }
    return out;
  }

  /** Whether the unresolved name at `i` is written like a use of a member: `x.name` or `name: value`. */
  private couldBeMember(file: SourceFile, i: number, target: Target & { kind: 'decls' }): boolean {
    const { tokens } = file.parsed;
    const { decl } = target.decls[0];
    if (tokens[i - 1]?.text === '.') {
      if (isLeading(file, i - 1)) return true;
      const { path } = this.exprEndingAt(file, i - 2, enclosingDecl(file.parsed, tokens[i].start)?.namespace ?? '');
      return !path?.startsWith('std.');
    }
    return decl.kind === 'field' && tokens[i + 1]?.text === ':';
  }

  /**
   * An operation of a service or trait, with the same operation in every layer or `impl` of it. They share one name.
   * Returns a reason when part of the family can't be changed.
   */
  private family(target: Located): Located[] | string {
    const container = target.file.parsed.decls.find((d) => d.members.includes(target.decl));
    if (!container || target.decl.kind !== 'operation') return [target];
    const contractOf = (d: Decl) => {
      const name = d.kind === 'layer' ? d.type : d.kind === 'impl' ? d.name : undefined;
      return name === undefined ? undefined : this.resolvePath(baseType(name), d.namespace).find(({ decl }) => decl.kind === 'service' || decl.kind === 'trait');
    };
    const implementer = container.kind === 'layer' || container.kind === 'impl';
    const contract = implementer ? contractOf(container)?.decl : container;
    if (!contract) return `What \`${container.name}\` implements isn't in this workspace.`;
    const out: Located[] = [];
    for (const file of this.files.values()) {
      for (const decl of file.parsed.decls) {
        if (decl !== contract && contractOf(decl)?.decl !== contract) continue;
        for (const m of decl.members) if (m.kind === 'operation' && plain(m.simple) === plain(target.decl.simple)) out.push({ file, decl: m });
      }
    }
    // A layer's own helper has no counterpart in the service.
    return contract.members.some((m) => plain(m.simple) === plain(target.decl.simple)) ? out : [target];
  }

  /** The edits that rename `target`, or why it can't be renamed. */
  rename(target: Target, to: string): Rename | string {
    if (!isIdentifier(to)) return `\`${to}\` isn't a name Blood accepts.`;
    if (target.kind === 'decls') {
      if (!target.certain) return 'Several declarations have this name, and nothing here says which one is meant. Rename it from its declaration.';
      const family = this.family(target.decls[0]);
      if (typeof family === 'string') return family;
      if (family.length > 1) target = { ...target, decls: family };
      if (target.decls.some(({ file }) => file.library)) return 'This is declared in a dependency or the standard library.';
      const { decl } = target.decls[0];
      const clash = this.named(to).some(({ file, decl: d }) => !file.library && qualified(d) === qualified(decl).slice(0, -decl.simple.length) + to);
      if (clash) return `\`${to}\` already exists there.`;
    } else if (this.localClash(target, to)) {
      return `\`${to}\` is already used in this function.`;
    }
    const all = this.references(target, true);
    const refs = all.filter((r) => r.certain);
    const isLocal = target.kind === 'local';
    const edits = refs.map((r) => ({
      file: r.file, start: r.start, end: r.end,
      text: !r.shorthand ? to : isLocal ? `${r.file.parsed.source.slice(r.start, r.end)}: ${to}` : `${to}: ${r.file.parsed.source.slice(r.start, r.end)}`,
    }));
    return { edits, unsure: all.length - refs.length };
  }

  private localClash(target: Target & { kind: 'local' }, to: string): boolean {
    const { file, binding } = target;
    const root = enclosingDecl(file.parsed, binding.start);
    return !!root && file.parsed.tokens.some((t, i) => t.kind === 'ident' && t.text === to && t.start >= root.start && t.end <= root.end &&
      file.parsed.tokens[i - 1]?.text !== '.' && file.parsed.tokens[i + 1]?.text !== ':');
  }

  complete(file: SourceFile, offset: number): Completion[] {
    const { tokens, source } = file.parsed;
    let i = tokenIndexAt(tokens, offset) - 1;
    while (i >= 0 && tokens[i].kind === 'string' && tokens[i].end > offset) {
      // Inside a string, only an interpolation completes.
      if (!/\$\{[^}"]*$/.test(source.slice(tokens[i].start, offset))) return [];
      i--;
    }
    if (tokens[i]?.kind === 'string' && tokens[i].end > offset) return [];
    if (tokens[i]?.kind === 'number' && tokens[i].end === offset) return [];
    if (tokens[i]?.kind === 'ident' && tokens[i].end >= offset) i--;
    const root = enclosingDecl(file.parsed, offset);
    const namespace = root?.namespace ?? this.namespaceOf(file, offset);
    const dot = tokens[i];
    if (dot?.text === '.' && dot.kind === 'punct') {
      const prev = tokens[i - 1];
      const receiverLike = prev && (prev.kind === 'string' || isOperand(prev, dot) || /^[)\]}?]$/.test(prev.text)) &&
        !(newLine(file, i) && prev.text === '}');
      if (!receiverLike) return this.completeVariant(file, i, namespace);
      const e = this.exprEndingAt(file, i - 1, namespace);
      return e.type && !e.path ? this.completeMember(e.type, namespace) : e.path ? this.completePath(e.path, namespace) : [];
    }
    return this.completeName(file, offset, namespace, root);
  }

  private namespaceOf(file: SourceFile, offset: number): string {
    let ns = '';
    for (const d of file.parsed.decls) {
      if (d.start > offset && ns) break;
      ns = d.namespace;
    }
    return ns;
  }

  private completeMember(type: string, namespace: string): Completion[] {
    return this.members(type, namespace).map(({ decl }) => decl.kind === 'field'
      ? { label: decl.simple, kind: decl.kind, detail: decl.type, doc: decl.doc, rank: 0 }
      : { label: decl.simple, kind: decl.kind, detail: decl.signature, doc: decl.doc, snippet: callSnippet(decl, true), rank: 1 });
  }

  private completePath(path: string, namespace: string): Completion[] {
    this.refresh();
    const out = new Map<string, Completion>();
    const prefixes = new Set<string>();
    for (let ns = namespace; ; ns = ns.slice(0, Math.max(0, ns.lastIndexOf('.')))) {
      prefixes.add(ns ? `${ns}.${path}.` : `${path}.`);
      if (!ns) break;
    }
    prefixes.add(`std.${path}.`);
    for (const [key, list] of this.byQualified) {
      for (const prefix of prefixes) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        const { decl, file } = list[0];
        if (decl.kind === 'field' || (file.library && decl.isPrivate)) continue;
        const name = rest.split('.')[0];
        if (rest === name) out.set(name, declCompletion(decl, 0));
        else if (!out.has(name)) out.set(name, { label: name, kind: 'namespace', rank: 1 });
      }
    }
    return [...out.values()];
  }

  private completeVariant(file: SourceFile, dot: number, namespace: string): Completion[] {
    const expected = this.typeDecl(this.expectedType(file, dot, namespace), namespace);
    if (expected?.decl.kind === 'enum') return expected.decl.members.map((m) => declCompletion(m, 0));
    const out = new Map<string, Completion>();
    for (const f of this.files.values()) {
      if (f.library) continue;
      for (const d of f.parsed.decls) if (d.kind === 'enum') for (const m of d.members) if (!out.has(m.simple)) out.set(m.simple, { ...declCompletion(m, 1), detail: m.name });
    }
    for (const [label, snippet] of [['Some', 'Some(${1:value})'], ['None', 'None'], ['Ok', 'Ok(${1:value})'], ['Err', 'Err(${1:error})']]) {
      if (!out.has(label)) out.set(label, { label, kind: 'variant', snippet, rank: 2 });
    }
    return [...out.values()];
  }

  private completeName(file: SourceFile, offset: number, namespace: string, root: Decl | undefined): Completion[] {
    const out = new Map<string, Completion>();
    const add = (c: Completion) => {
      if (!out.has(c.label)) out.set(c.label, c);
    };
    const { tokens } = file.parsed;
    const open = openerOf(tokens, tokenIndexAt(tokens, offset));
    if (open > 0 && tokens[open].text === '{') {
      const owner = this.literalOwner(file, open, namespace);
      if (owner) {
        const close = matching(tokens, open);
        const written = new Set(tokens.slice(open, close).filter((t, k, all) => t.kind === 'ident' && all[k + 1]?.text === ':').map((t) => t.text));
        for (const m of owner.decl.members) {
          if (m.kind === 'field' && !written.has(m.simple)) add({ label: m.simple, kind: 'field', detail: m.type, doc: m.doc, snippet: `${m.simple}: $0`, rank: 0 });
        }
      }
    }
    for (const b of localsAt(file.parsed, offset)) add({ label: b.name, kind: 'local', detail: this.bindingType(file, b, namespace), rank: 1 });
    this.refresh();
    for (const [key, list] of this.byQualified) {
      const { decl, file: f } = list[0];
      if (decl.kind === 'field' || decl.kind === 'variant' || decl.kind === 'operation' || decl.owner) continue;
      if (decl.namespace !== namespace || f.library) continue;
      if (key.split('.').length === (namespace ? namespace.split('.').length : 0) + 1) add(declCompletion(decl, 2));
    }
    for (const ns of this.namespaces) add({ label: ns.split('.')[0], kind: 'namespace', rank: 3 });
    for (const t of PRELUDE_TYPES) add({ label: t, kind: 'type', rank: 4 });
    if (root || offset >= 0) for (const k of KEYWORD_COMPLETIONS) add({ label: k, kind: 'keyword', rank: 5 });
    return [...out.values()];
  }

  /** The call whose arguments surround `offset`. */
  private callAt(file: SourceFile, offset: number, namespace: string): { decl: Decl; active: number; method: boolean; param?: Param } | undefined {
    const { tokens } = file.parsed;
    let i = tokenIndexAt(tokens, offset) - 1;
    let depth = 0;
    let active = 0;
    for (; i >= 0; i--) {
      const t = tokens[i];
      if (t.kind !== 'punct') continue;
      if (t.text === ')' || t.text === ']' || t.text === '}') depth++;
      else if (t.text === '(' || t.text === '[' || t.text === '{') {
        if (depth-- === 0) break;
      } else if (t.text === ',' && depth === 0) active++;
    }
    if (i < 1 || tokens[i].text !== '(') return undefined;
    const callee = beforeTypeArgs(tokens, i - 1);
    if (tokens[callee]?.kind !== 'ident') return undefined;
    if (declaredAt(enclosingDecl(file.parsed, tokens[callee].start), tokens[callee].start)) return undefined;
    const target = this.targetOf(file, callee);
    if (target?.kind !== 'decls' || (!target.certain && target.decls.length > 1)) return undefined;
    const { decl } = target.decls[0];
    if (!decl.params) return undefined;
    const method = tokens[callee - 1]?.text === '.' && !this.exprEndingAt(file, callee - 2, namespace).path;
    return { decl, active, method, param: decl.params[active + (method ? 1 : 0)] };
  }

  signatureAt(file: SourceFile, offset: number): SignatureInfo | undefined {
    const root = enclosingDecl(file.parsed, offset);
    const call = this.callAt(file, offset, root?.namespace ?? '');
    if (!call) return undefined;
    const params = (call.decl.params ?? []).slice(call.method ? 1 : 0).map((p) => `${p.mode ? p.mode + ' ' : ''}${p.name}: ${p.type}`);
    const label = `${call.decl.name}(${params.join(', ')})${call.decl.returns ? ` -> ${call.decl.returns}` : ''}`;
    return { label, doc: call.decl.doc, params, active: call.active };
  }

  /** Add an arm for every case the `match` around `offset` leaves out. */
  fillMatch(file: SourceFile, offset: number): Edit | undefined {
    const { tokens } = file.parsed;
    const namespace = enclosingDecl(file.parsed, offset)?.namespace ?? '';
    // The cursor may be in the head or in the body.
    for (let i = tokenIndexAt(tokens, offset + 1) - 1, floor = Math.max(0, i - 4000); i >= floor; i--) {
      if (tokens[i].kind !== 'ident' || tokens[i].text !== 'match') continue;
      let open = i + 1;
      while (open < tokens.length && tokens[open].text !== '{') open = /^[([]$/.test(tokens[open].text) ? matching(tokens, open) + 1 : open + 1;
      const close = matching(tokens, open);
      if (!tokens[close] || tokens[close].end < offset) continue;
      const matched = this.exprEndingAt(file, open - 1, namespace);
      const target = matched.first === i + 1 ? this.typeDecl(matched.type, namespace) : undefined;
      if (target?.decl.kind !== 'enum') return undefined;
      const covered = new Set<string>();
      let depth = 0;
      let inPattern = true;
      for (let j = open + 1; j < close; j++) {
        const t = tokens[j];
        if (t.kind === 'punct' && /^[([{]$/.test(t.text)) depth++;
        else if (t.kind === 'punct' && /^[)\]}]$/.test(t.text)) depth--;
        if (depth) continue;
        if (t.text === '=>') inPattern = false;
        else if (t.text === ',' || newLine(file, j)) inPattern = true;
        if (!inPattern) continue;
        if (t.text === '_') return undefined;
        // A guarded arm doesn't cover its case.
        const guard = tokens.slice(j, close).find((x) => x.text === '=>' || x.text === 'if')?.text === 'if';
        if (t.kind === 'ident' && tokens[j - 1].text === '.' && !guard) covered.add(plain(t.text));
      }
      const missing = target.decl.members.filter((m) => m.kind === 'variant' && !covered.has(plain(m.simple)));
      if (!missing.length) return undefined;
      const arms = missing.map((m) => `.${m.simple}${m.bodyStart === undefined ? '' : m.members.length ? ` { ${m.members.map((f) => f.simple).join(', ')} }` : '(_)'} => $${snake(m.simple)},`);
      return this.insertLines(file, i, open, close, arms);
    }
    return undefined;
  }

  /** Write the fields the literal around `offset` leaves out and that have no default. */
  fillFields(file: SourceFile, offset: number): Edit | undefined {
    const { tokens } = file.parsed;
    const namespace = enclosingDecl(file.parsed, offset)?.namespace ?? '';
    let open = tokenIndexAt(tokens, offset);
    if (tokens[open]?.text !== '{' && tokens[open + 1]?.text === '{') open++;
    if (tokens[open]?.text !== '{') open = openerOf(tokens, open);
    if (open < 1 || tokens[open].text !== '{' || declaredAt(enclosingDecl(file.parsed, tokens[open].start), tokens[open - 1].start)) return undefined;
    const owner = this.literalOwner(file, open, namespace);
    if (!owner) return undefined;
    const close = matching(tokens, open);
    const written = new Set<string>();
    for (let j = open + 1; j < close; j++) {
      const t = tokens[j];
      if (t.text === '..') return undefined;
      if (t.kind === 'punct' && /^[([{]$/.test(t.text)) j = matching(tokens, j);
      else if (t.kind === 'ident' && (tokens[j + 1]?.text === ':' || isShorthand(file, j))) written.add(plain(t.text));
    }
    const missing = owner.decl.members.filter((m) => m.kind === 'field' && !written.has(plain(m.simple)) && !/[^=!<>]=[^=]/.test(m.signature));
    if (!missing.length) return undefined;
    return this.insertLines(file, open, open, close, missing.map((m) => `${m.simple}: $${plain(m.simple)},`));
  }

  /** Put `lines` before the brace at `close`, one level deeper than the line `anchor` is on. */
  private insertLines(file: SourceFile, anchor: number, open: number, close: number, lines: string[]): Edit {
    const { tokens, source } = file.parsed;
    const lineStart = source.lastIndexOf('\n', tokens[anchor].start - 1) + 1;
    const outer = /^[ \t]*/.exec(source.slice(lineStart))![0];
    const inner = outer + (outer.includes('\t') ? '\t' : '    ');
    const last = tokens[close - 1];
    const empty = close === open + 1;
    const comma = empty || last.text === ',' || newLine(file, close) && lines[0].includes('=>') ? '' : ',';
    return { file, start: last.end, end: tokens[close].start, text: `${comma}\n${lines.map((l) => inner + l).join('\n')}\n${outer}` };
  }

  typeHints(file: SourceFile, from: number, to: number): TypeHint[] {
    const out: TypeHint[] = [];
    const { tokens } = file.parsed;
    for (let i = tokenIndexAt(tokens, from); i < tokens.length && tokens[i].start < to; i++) {
      if (tokens[i].text !== 'let' || tokens[i].kind !== 'ident' || tokens[i + 1]?.kind !== 'ident' || tokens[i + 2]?.text !== '=') continue;
      const b = lookupLocal(file.parsed, tokens[i + 1].text, tokens[i + 1].start);
      if (!b?.init || b.type) continue;
      // `let c = Color { .. }` already shows its type.
      if (/^[A-Z]/.test(tokens[b.init[0]]?.text ?? '') && tokens[b.init[0] + 1]?.text === '{') continue;
      const type = this.bindingType(file, b, enclosingDecl(file.parsed, b.start)?.namespace ?? '');
      if (type) out.push({ offset: b.end, type });
    }
    return out;
  }
}

/** `$name` is a typed hole: the compiler reports what belongs there. */
function snake(name: string): string {
  return plain(name).replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

/** A generic function's return type names its parameters. Only show one that's fully known. */
function returned(decl: Decl, explicit: string): string | undefined {
  const generic = /\b(?:fn|service)\s+[\w.#]+<(.+?)>\s*\(/.exec(decl.signature);
  if (!generic || !decl.returns) return decl.returns;
  const names = typeArgs(`x<${generic[1]}>`).map((g) => g.split(':')[0].trim());
  const values = explicit ? typeArgs(`x${explicit}`) : [];
  let known = true;
  const type = decl.returns.replace(/\b[A-Z]\w*\b/g, (word) => {
    const at = names.indexOf(word);
    if (at < 0) return word;
    if (!values[at]) known = false;
    return values[at] ?? word;
  });
  return known ? type : undefined;
}

function sameType(written: string, own: string): boolean {
  const base = baseType(written);
  return base === own || own.endsWith(`.${base}`);
}

export function qualified(decl: Decl): string {
  const name = decl.name.replace(/r#/g, '');
  const ns = decl.namespace.replace(/r#/g, '');
  return !ns || name === ns || name.startsWith(ns + '.') ? name : `${ns}.${name}`;
}

function declaredAt(decl: Decl | undefined, offset: number): Decl | undefined {
  if (!decl) return undefined;
  if (decl.nameStart === offset) return decl;
  for (const m of decl.members) {
    if (m.start <= offset && offset <= m.end) {
      const got = declaredAt(m, offset);
      if (got) return got;
    }
  }
  return undefined;
}

/** The first `if` of the chain that the block at `open` is a branch of, or -1. */
function ifHead(tokens: Token[], open: number): number {
  for (;;) {
    if (tokens[open - 1]?.text === 'else') {
      open = openerBefore(tokens, open - 2);
      if (open < 1) return -1;
      continue;
    }
    let j = open - 1;
    while (j >= 0 && tokens[j].text !== 'if' && !/^[{};]$/.test(tokens[j].text)) j--;
    if (tokens[j]?.text !== 'if') return -1;
    if (tokens[j - 1]?.text !== 'else') return j;
    open = openerBefore(tokens, j - 2);
    if (open < 1) return -1;
  }
}

/** The `match` whose arms open at `open`, or -1. */
function matchHead(tokens: Token[], open: number): number {
  if (open < 1 || tokens[open].text !== '{') return -1;
  for (let j = open - 1; j >= 0 && tokens[j].text !== '{' && tokens[j].text !== '}'; j--) {
    if (tokens[j].text === 'match' && tokens[j].kind === 'ident') return j;
  }
  return -1;
}

/** Whether the `.` at `dot` starts an expression or a pattern, like `.None`, instead of reading a member of what's before it. */
function isLeading(file: SourceFile, dot: number): boolean {
  const { tokens } = file.parsed;
  const before = tokens[dot - 1];
  if (!before) return true;
  // Only variants and constants are capitalized, and nobody splits `Type.Name` over two lines. So this is the next `match` arm:
  //   .Left => 0
  //   .Center => 1
  if (/^(?:r#)?[A-Z]/.test(tokens[dot + 1]?.text ?? '') && (newLine(file, dot) || before.text === '}' || before.kind === 'number')) return true;
  return !(isOperand(before, tokens[dot]) || before.kind === 'string' || before.kind === 'number' || (before.kind === 'punct' && /^[)\]}?>]$/.test(before.text)));
}

function newLine(file: SourceFile, i: number): boolean {
  const { tokens, source } = file.parsed;
  return i === 0 || source.slice(tokens[i - 1].end, tokens[i].start).includes('\n');
}

/** The bracket that opens at `close`'s partner. */
function openerBefore(tokens: Token[], close: number): number {
  let depth = 0;
  for (let i = close; i >= 0; i--) {
    if (tokens[i].kind !== 'punct') continue;
    const t = tokens[i].text;
    if (t === ')' || t === ']' || t === '}') depth++;
    else if ((t === '(' || t === '[' || t === '{') && --depth === 0) return i;
  }
  return -1;
}

/** The innermost bracket around token `i`. */
function openerOf(tokens: Token[], i: number): number {
  let depth = 0;
  for (let j = i - 1; j >= 0; j--) {
    if (tokens[j].kind !== 'punct') continue;
    const t = tokens[j].text;
    if (t === ')' || t === ']' || t === '}') depth++;
    else if ((t === '(' || t === '[' || t === '{') && depth-- === 0) return j;
  }
  return -1;
}

function beforeTypeArgs(tokens: Token[], i: number): number {
  if (tokens[i]?.text !== '>') return i;
  let depth = 0;
  for (let j = i; j >= 0 && j > i - 60; j--) {
    if (tokens[j].text === '>') depth++;
    else if (tokens[j].text === '<' && --depth === 0) return j - 1;
  }
  return i;
}

function isShorthand(file: SourceFile, i: number): boolean {
  const { tokens } = file.parsed;
  const prev = tokens[i - 1]?.text;
  const next = tokens[i + 1]?.text;
  if ((prev !== '{' && prev !== ',') || (next !== ',' && next !== '}') || tokens[i].interpolated) return false;
  const open = openerOf(tokens, i);
  const owner = tokens[open - 1];
  if (tokens[open]?.text !== '{' || !owner) return false;
  // A block that holds one name, such as `else { x }`, isn't a literal.
  return owner.text === '.' || owner.text === '>' || (owner.kind === 'ident' && /^(?:r#)?[A-Z]/.test(owner.text) && !isHead(tokens, open));
}

/** Whether the braces at `open` are a block after `if X` or `match X`. */
function isHead(tokens: Token[], open: number): boolean {
  for (let j = open - 1; j >= 0 && j > open - 40; j--) {
    const t = tokens[j].text;
    if (t === '{' || t === '}' || t === '=' || t === '(' || t === ',') return false;
    if (t === 'if' || t === 'while' || t === 'match' || t === 'in') return true;
    if (t === 'is' || t === '->') return t === '->';
  }
  return false;
}

export function callSnippet(decl: Decl, method: boolean): string {
  const params = (decl.params ?? []).slice(method ? 1 : 0);
  if (!params.length) return `${decl.simple}()`;
  return `${decl.simple}(${params.map((p, i) => `\${${i + 1}:${p.mode ? p.mode + ' ' : ''}${p.name}}`).join(', ')})`;
}

function declCompletion(decl: Decl, rank: number): Completion {
  const base: Completion = { label: decl.simple, kind: decl.kind, detail: decl.signature, doc: decl.doc, rank };
  if (decl.kind === 'fn' || decl.kind === 'operation') base.snippet = callSnippet(decl, false);
  if (decl.kind === 'variant' && decl.bodyStart !== undefined) {
    base.snippet = decl.members.length
      ? `${decl.simple} { ${decl.members.map((m, i) => `${m.simple}: \${${i + 1}:${m.type}}`).join(', ')} }`
      : `${decl.simple}($1)`;
  }
  return base;
}

export { expressionEnd };
