import { describe, expect, test } from 'bun:test';
import { tokenize } from '../src/lang/lexer';
import { parse, walk } from '../src/lang/parser';
import { BloodWorkspace, Edit, SourceFile } from '../src/lang/workspace';

/** Load a source with one `|` marking the cursor. */
function open(marked: string, others: Record<string, string> = {}, library: Record<string, string> = {}) {
  const at = marked.indexOf('¦');
  const ws = new BloodWorkspace();
  for (const [id, text] of Object.entries(others)) ws.set(id, text);
  for (const [id, text] of Object.entries(library)) ws.set(id, text, true);
  const file = ws.set('main', marked.replace('¦', ''));
  return { ws, file, at };
}

function apply(file: SourceFile, edits: Edit[]): string {
  let text = file.parsed.source;
  for (const e of edits.filter((x) => x.file === file).sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
  return text;
}

function rename(marked: string, to: string, others: Record<string, string> = {}): string {
  const { ws, file, at } = open(marked, others);
  const target = ws.targetAt(file, at);
  if (!target) return 'no target';
  const edits = ws.rename(target, to);
  if (typeof edits === 'string') return `refused: ${edits}`;
  return edits.unsure ? `unsure: ${edits.unsure}` : apply(file, edits.edits);
}

const labels = (marked: string, others = {}, library = {}) => {
  const { ws, file, at } = open(marked, others, library);
  return ws.complete(file, at).sort((a, b) => a.rank - b.rank).map((c) => c.label);
};

const SHAPES = `namespace app

/// A point.
pub struct Point { pub x: f32, pub y: f32 = 0.0 }
pub enum Side { Left, Right, Edge { at: u64 } }
pub struct Row { pub side: Side, pub points: Vec<Point> }
pub const Point.ZERO: Point = Point { x: 0.0, y: 0.0 }
pub fn Point.new(x: f32, y: f32) -> Point { Point { x: x, y: y } }
/// Move a point.
pub fn Point.shift(p: Point, dx: f32, mut log: Log) -> Point { p }
pub fn place(side: Side, count: u64) -> Row { Row { side, points: [] } }
`;

describe('lexer', () => {
  test('finds names inside interpolated strings, but not in raw ones', () => {
    const names = tokenize('"a $b ${c.d + "x$e"} $$f" r#"$g"#').filter((t) => t.kind === 'ident').map((t) => t.text);
    expect(names).toEqual(['b', 'c', 'd', 'e']);
  });
  test('keeps ranges and floats apart', () => {
    expect(tokenize('0..10 1.5 x.0').map((t) => t.text)).toEqual(['0', '..', '10', '1.5', 'x', '.', '0']);
  });
  test('an unfinished string does not hide the next declaration', () => {
    expect(parse('fn a() { "oops\n}\n\nfn b() {}').decls.map((d) => d.name)).toContain('b');
  });
});

describe('parser', () => {
  test('reads declarations, members, docs and clauses', () => {
    const { decls } = parse(SHAPES + 'pub fn load(p: str) -> str needs { std.sys.Fs } fails { std.sys.IoError } { p }\ntest "it works" { assert true }\n');
    expect([...walk(decls)].map((d) => `${d.kind} ${d.name}`)).toEqual([
      'struct Point', 'field Point.x', 'field Point.y', 'enum Side', 'variant Side.Left', 'variant Side.Right', 'variant Side.Edge', 'field Side.Edge.at',
      'struct Row', 'field Row.side', 'field Row.points', 'const Point.ZERO', 'fn Point.new', 'fn Point.shift', 'fn place', 'fn load', 'test it works']);
    expect(decls[0].doc).toBe('A point.');
    expect(decls.find((d) => d.name === 'load')!.signature).toBe('pub fn load(p: str) -> str needs { std.sys.Fs } fails { std.sys.IoError }');
  });
});

describe('completion', () => {
  test('fields and methods after a dot', () => {
    expect(labels('namespace app\nfn f(p: Point) { p.¦ }', { s: SHAPES })).toEqual(['x', 'y', 'shift']);
  });
  test('follows calls, fields and indexing', () => {
    expect(labels('namespace app\nfn f() { let r = place(.Left, 1)\n r.points[0].¦ }', { s: SHAPES })).toEqual(['x', 'y', 'shift']);
  });
  test('companions after a type name', () => {
    expect(labels('namespace app\nfn f() { let p = Point.¦ }', { s: SHAPES })).toEqual(['ZERO', 'new', 'shift']);
  });
  test('variants where an enum is expected', () => {
    expect(labels('namespace app\nfn f() { place(.¦) }', { s: SHAPES })).toEqual(['Left', 'Right', 'Edge']);
    expect(labels('namespace app\nfn f() { let r = Row { side: .¦ } }', { s: SHAPES })).toEqual(['Left', 'Right', 'Edge']);
    expect(labels('namespace app\nfn f(s: Side) { match s { .¦ } }', { s: SHAPES })).toEqual(['Left', 'Right', 'Edge']);
  });
  test('missing fields in a literal come first', () => {
    expect(labels('namespace app\nfn f() { let p = Point { x: 1.0, ¦ } }', { s: SHAPES })[0]).toBe('y');
  });
  test('locals in scope only', () => {
    const got = labels('namespace app\nfn f(a: u64) { if true { let hidden = 1 }\n for i in 0..a { let b = i\n ¦ } }');
    expect(got.slice(0, 3).sort()).toEqual(['a', 'b', 'i']);
    expect(got).not.toContain('hidden');
  });
  test('library methods, without private ones', () => {
    const std = 'namespace std\npub fn std.text.trim(s: str) -> str { s }\npriv fn std.text.secret(s: str) -> str { s }\n';
    expect(labels('namespace app\nfn f(s: str) { s.trim().¦ }', {}, { std })).toEqual(['trim']);
  });
  test('nothing inside a string or after a number', () => {
    expect(labels('fn f() { "a.¦" }')).toEqual([]);
    expect(labels('fn f() { 1¦ }')).toEqual([]);
  });
});

describe('signature help', () => {
  test('leaves out a method receiver and tracks the argument', () => {
    const { ws, file, at } = open('namespace app\nfn f(p: Point) { p.shift(1.0, ¦) }', { s: SHAPES });
    expect(ws.signatureAt(file, at)).toEqual({ label: 'Point.shift(dx: f32, mut log: Log) -> Point', doc: 'Move a point.', params: ['dx: f32', 'mut log: Log'], active: 1 });
  });
  test('says nothing in a declaration', () => {
    const { ws, file, at } = open('fn f(a: u64, ¦b: u64) {}');
    expect(ws.signatureAt(file, at)).toBeUndefined();
  });
});

describe('rename', () => {
  test('keeps shadowed locals apart', () => {
    expect(rename('fn f() { let ¦a = 1\n let g = a\n let a = a + 2\n a }', 'z')).toBe('fn f() { let z = 1\n let g = z\n let a = z + 2\n a }');
  });
  test('reaches interpolated strings', () => {
    expect(rename('fn f(¦n: u64) { "x $n ${n + 1}" }', 'm')).toBe('fn f(m: u64) { "x $m ${m + 1}" }');
  });
  test('expands shorthand for a local and for a field', () => {
    expect(rename('namespace app\nfn f(¦side: Side) -> Row { Row { side, points: [] } }', 's', { s: SHAPES })).toContain('Row { side: s, points: [] }');
    expect(rename(SHAPES.replace('pub side: Side', 'pub ¦side: Side'), 'edge')).toContain('Row { edge: side, points: [] }');
  });
  test('renames a field but not a same-named field elsewhere', () => {
    const got = rename('struct A { ¦v: u64 }\nstruct B { v: u64 }\nfn f(a: A, b: B) -> u64 { a.v + b.v }\nfn g() -> A { A { v: 1 } }', 'w');
    expect(got).toBe('struct A { w: u64 }\nstruct B { v: u64 }\nfn f(a: A, b: B) -> u64 { a.w + b.v }\nfn g() -> A { A { w: 1 } }');
  });
  test('refuses when a use is ambiguous, a name is taken, or it is in a library', () => {
    expect(rename('struct A { ¦v: u64 }\nstruct B { v: u64 }\nfn f() { mystery().v }', 'w')).toBe('unsure: 1');
    expect(rename('fn ¦a() {}\nfn b() {}', 'b')).toStartWith('refused: `b` already exists');
    expect(rename('fn f(¦a: u64) { let b = a }', 'b')).toStartWith('refused: `b` is already used');
    expect(rename('fn f(¦a: u64) {}', 'match')).toStartWith('refused: `match`');
  });
  test('a service, its layers and their calls change together', () => {
    const source = 'service Out { fn put(s: str) }\nlayer Real: Out { fn put(s: str) { helper() } fn helper() {} }\nlayer Fake: Out { fn put(s: str) {} }\nfn f() needs { Out } { Out.put("x") }';
    const want = source.replaceAll('put(', 'send(');
    expect(rename(source.replace('Out { fn put', 'Out { fn ¦put'), 'send')).toBe(want);
    expect(rename(source.replace('Fake: Out { fn put', 'Fake: Out { fn ¦put'), 'send')).toBe(want);
    expect(rename(source.replace('} fn helper', '} fn ¦helper'), 'aid')).toContain('fn aid() {}');
  });
  test('does not touch an operation of a trait from a library', () => {
    const { ws, file, at } = open('namespace app\nstruct A {}\nimpl lib.Draw for A { fn ¦draw(a: A) {} }', {}, { l: 'namespace lib\npub trait Draw { fn draw(a: Self) }' });
    expect(ws.rename(ws.targetAt(file, at)!, 'paint')).toContain('declared in a dependency');
    const other = open('namespace app\nimpl gone.Draw for A { fn ¦draw(a: A) {} }');
    expect(other.ws.rename(other.ws.targetAt(other.file, other.at)!, 'paint')).toContain("isn't in this workspace");
  });
  test('reaches every arm of a match, whatever the arm above ends with', () => {
    const arms = (b: string) => `namespace app\nenum Side { Left, ${b}, Right { by: i64 } }\nfn f(s: Side) -> i64 {\n    match s {\n        .Left => 0\n        .${b} => { 1 }\n        .Right { by } => by\n    }\n}\n`;
    expect(rename(arms('Mid').replace('Mid', '¦Mid'), 'Middle')).toBe(arms('Middle'));
    const right = 'namespace app\nenum Side { Left, ¦Right }\nfn f(s: Side) -> i64 {\n    match s {\n        .Left => {}\n        .Right => g(1)\n    }\n}\nfn h() -> Side {\n    for i in 0..2 {}\n    .Right\n}\n';
    expect(rename(right, 'East')).toBe(right.replace('¦', '').replaceAll('Right', 'East'));
  });
  test('the value of an arm is not of the type that is matched', () => {
    const src = 'namespace app\nenum In { ¦Flat }\nenum Out { Flat }\nfn f(i: In) -> Out {\n    match i {\n        .Flat => .Flat\n    }\n}\nfn g(i: In) -> Out {\n    match i {\n        .Flat => { .Flat }\n    }\n}\n';
    expect(rename(src, 'Even')).toBe(src.replace('¦', '').replace('In { Flat', 'In { Even').replaceAll('.Flat =>', '.Even =>'));
  });
  test('renames a field of a variant where a pattern unpacks it', () => {
    const src = 'namespace app\nenum Shape { Cube { half: i64 }, Ball { radius: i64, ¦rows: i64 } }\nfn f(s: Shape) -> i64 {\n    match s {\n        .Cube { half } => {\n            half\n        },\n        .Ball { radius, rows } => radius + rows,\n    }\n}\n';
    expect(rename(src, 'lines')).toBe(src.replace('¦', '').replace('rows: i64', 'lines: i64').replace('radius, rows }', 'radius, lines: rows }'));
    expect(rename('namespace app\nenum Shape { Ball { ¦rows: i64 } }\nfn f() -> i64 {\n    match mystery() {\n        .Ball { rows } => rows\n    }\n}\n', 'lines')).toBe('unsure: 1');
  });
  test('a local used in an arm below one that ends in braces', () => {
    const src = 'namespace app\nfn f(k: Kind, ¦by: i64) -> i64 {\n    match k {\n        .A => { g(by) }\n        .B => { by + 1 }\n        .C { n } => g(by, n)\n        .D => { assert by == 1 }\n    }\n}\n';
    expect(rename(src, 'step')).toBe(src.replace('¦', '').replaceAll('by', 'step'));
  });
  test('a local used in the variant on the next line', () => {
    const src = 'namespace app\nfn f(m: Map<str, u64>) -> Option<u64> {\n    let ¦at = m.lookup("a") ?? fail err("no")\n    .Some(at)\n}\nfn g(s: str) -> str {\n    let at = s\n        .trim()\n    at\n}\n';
    expect(rename(src, 'spot')).toBe(src.replace('¦', '').replace('let at = m', 'let spot = m').replace('.Some(at)', '.Some(spot)'));
  });
  test('a payload used in an arm above another', () => {
    const src = 'namespace app\nfn f(k: Kind) -> i64 {\n    match k {\n        .A { ¦half } => g(half, 0, half)\n        .B { half } => g(half)\n    }\n}\n';
    expect(rename(src, 'part')).toBe(src.replace('¦', '').replace('.A { half } => g(half, 0, half)', '.A { half: part } => g(part, 0, part)'));
  });
  test('a label and a package that share a name with a local and a function', () => {
    const src = 'namespace app\nfn f(¦seed: u32) { let n = noise.Noise { seed: seed } }\nfn noise(n: u32) -> u32 { n }\nfn g() -> u32 { noise(1) }\n';
    expect(rename(src, 'start')).toBe(src.replace('¦', '').replace('(seed', '(start').replace(': seed }', ': start }'));
    expect(rename(src.replace('¦', '').replace('fn noise', 'fn ¦noise'), 'hiss')).toBe(src.replace('¦', '').replace('fn noise', 'fn hiss').replace('{ noise(1)', '{ hiss(1)'));
  });
  test('the value of an if branch has the type of the whole expression', () => {
    const src = 'namespace app\nenum Parity { ¦Even, Odd }\nenum Other { Even }\nfn f(n: u64) -> Parity {\n    if n % 2 == 0 { .Even } else if n == 7 { .Even } else { .Odd }\n}\nfn g(n: u64) {\n    let p: Parity = if n == 1 { .Odd } else { .Even }\n}\n';
    expect(rename(src, 'Pair')).toBe(src.replace('¦', '').replace('Parity { Even', 'Parity { Pair').replaceAll('.Even', '.Pair'));
  });
  test('sees names that are only keywords elsewhere', () => {
    const src = 'namespace app\nstruct Row { ¦side: i64 }\nfn f(rows: Vec<Row>) -> i64 {\n    let service = rows[0]\n    for layer in rows { g(layer.side) }\n    service.side\n}\n';
    expect(rename(src, 'edge')).toBe(src.replace('¦', '').replaceAll('side', 'edge'));
  });
  test('counts a use it cannot resolve as unclear', () => {
    expect(rename('namespace app\nenum Side { ¦Left }\nfn f() { mystery().Left }\n', 'West')).toBe('unsure: 1');
  });
  test('a method call that may come from a trait is not missed', () => {
    expect(rename('trait Draw { fn ¦draw(a: Self) }\nstruct A {}\nimpl Draw for A { fn draw(a: A) {} }\nfn f(a: A) { a.draw() }', 'paint')).toStartWith('unsure');
  });
  test('closures, match arms and loops have their own scope', () => {
    expect(rename('fn f(x: u64, xs: Vec<u64>) { xs.filter { ¦x => x > 1 }\n x }', 'y')).toBe('fn f(x: u64, xs: Vec<u64>) { xs.filter { y => y > 1 }\n x }');
    expect(rename('fn f(o: Option<u64>, v: u64) -> u64 { match o { .Some(¦v) => v + 1, .None => v } }', 'w')).toBe('fn f(o: Option<u64>, v: u64) -> u64 { match o { .Some(w) => w + 1, .None => v } }');
  });
});

describe('type hints', () => {
  test('shows types that are known', () => {
    const { ws, file } = open('namespace app\nfn f() { let a = Point.new(1.0, 2.0)\n let b = a.x\n let c = Point { x: 1.0 }\n let d = who() }', { s: SHAPES });
    expect(ws.typeHints(file, 0, 1e9).map((h) => h.type)).toEqual(['app.Point', 'f32']);
  });
});

describe('fill in', () => {
  const fill = (marked: string, what: 'fillMatch' | 'fillFields') => {
    const { ws, file, at } = open(marked, { s: SHAPES });
    const edit = ws[what](file, at);
    return edit && apply(file, [edit]);
  };
  test('adds the match arms that are missing', () => {
    expect(fill('namespace app\nfn f(s: Side) -> u64 {\n    ma¦tch s {\n        .Left => 1\n    }\n}', 'fillMatch'))
      .toBe('namespace app\nfn f(s: Side) -> u64 {\n    match s {\n        .Left => 1\n        .Right => $right,\n        .Edge { at } => $edge,\n    }\n}');
  });
  test('leaves a complete match alone, but not one with a guard', () => {
    expect(fill('namespace app\nfn f(s: Side) { ma¦tch s { .Left | .Right => 1, .Edge { at } => at } }', 'fillMatch')).toBeUndefined();
    expect(fill('namespace app\nfn f(s: Side) { ma¦tch s { .Left => 1, _ => 2 } }', 'fillMatch')).toBeUndefined();
    expect(fill('namespace app\nfn f(s: Side) { ma¦tch s { .Left | .Right => 1, .Edge { at } if at > 1 => at } }', 'fillMatch')).toContain('.Edge { at } => $edge');
  });
  test('adds only the fields that have no default', () => {
    expect(fill('namespace app\nfn f() {\n    Point {¦}\n}', 'fillFields')).toBe('namespace app\nfn f() {\n    Point {\n        x: $x,\n    }\n}');
    expect(fill('namespace app\nfn f() { Point { ¦x: 1.0 } }', 'fillFields')).toBeUndefined();
  });
});
