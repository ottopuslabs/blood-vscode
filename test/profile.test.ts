import { describe, expect, test } from 'bun:test';
import { HotLine, comparable, compare, matchLines, sameSources, toRun } from '../src/profileCompare';

const run = (source: string, wallMs: number, hot: [line: number, samples: number, fn?: string][], total = 1000) => toRun(
  hot.map(([line, samples, fn = 'app.f']): HotLine => ({ fn_name: fn, file: 'a.blood', line, samples, self_pct: samples / total * 100 })),
  total, wallMs, new Map([['/p/a.blood', source]]), (f) => `/p/${f}`);

describe('matching lines', () => {
  const pairs = (a: string, b: string) => Object.fromEntries(matchLines(a, b));
  test('follows lines that moved down', () => {
    expect(pairs('a\nb\nc', 'new\na\nb\nc')).toEqual({ 2: 1, 3: 2, 4: 3 });
  });
  test('pairs a line that was edited in place', () => {
    expect(pairs('a\nn / 2\nc', 'a\nn >> 1\nc')).toEqual({ 1: 1, 2: 2, 3: 3 });
  });
  test('leaves out lines that replaced a different number of lines', () => {
    expect(pairs('a\nold\nc', 'a\nx\ny\nc')).toEqual({ 1: 1, 4: 3 });
  });
  test('sees through indentation, and handles several edits', () => {
    expect(pairs('a\nb\nc\nd\ne', 'a\nif x {\n    b\n}\nc\nD\ne')).toEqual({ 1: 1, 3: 2, 5: 3, 6: 4, 7: 5 });
  });
  test('handles removed lines and empty files', () => {
    expect(pairs('a\nb\nc', 'a\nc')).toEqual({ 1: 1, 2: 3 });
    expect(pairs('', 'a\nb')).toEqual({});
  });
});

describe('comparing profiles', () => {
  test('compares time, not shares', () => {
    // Line 1 got faster, so line 2 has a larger share of a shorter run and takes as long as before.
    const got = compare(run('a\nb', 1000, [[1, 600], [2, 400, 'app.g']]), run('a\nb ', 500, [[1, 200], [2, 800, 'app.g']]));
    expect([...got.lines.get('/p/a.blood')!]).toEqual([[1, { before: 600, after: 100 }]]);
  });
  test('ignores differences that sampling alone explains', () => {
    const got = compare(run('a\nb', 1000, [[1, 500], [2, 12]]), run('a\nb ', 1000, [[1, 540], [2, 5]]));
    expect(got).toEqual({ lines: new Map(), functions: [] });
  });
  test('follows a line that moved, and marks a new one', () => {
    const got = compare(run('a\nhot\nz', 1000, [[2, 800]]), run('top\na\nhot\nz', 1000, [[3, 300], [1, 400, 'app.g']]));
    expect([...got.lines.get('/p/a.blood')!]).toEqual([[3, { before: 800, after: 300 }], [1, { after: 400 }]]);
    expect(got.functions).toEqual([
      { name: 'app.f', change: { before: 800, after: 300 } },
      { name: 'app.g', change: { before: 0, after: 400 } },
    ]);
  });
  test('shows a line that no longer takes time', () => {
    const got = compare(run('a\nb', 1000, [[1, 300], [2, 700]]), run('a\nb ', 680, [[2, 1000]]));
    expect([...got.lines.get('/p/a.blood')!]).toEqual([[1, { before: 300, after: 0 }]]);
  });
  test('ignores samples that wander between lines of one function', () => {
    // Seen with Blood 0.0.28: the same program, and the samples of one line are on another in the next run.
    expect(compare(run('a\nb', 1000, [[1, 70], [2, 0]]), run('a\nb ', 1000, [[1, 0], [2, 70]])).lines.size).toBe(0);
    // A line can't have got faster by losing its samples to a new one in a slower function.
    const got = compare(run('a\nb', 1000, [[1, 500], [2, 120]]), run('a\nb\nc', 2000, [[1, 500], [3, 300]]));
    expect([...got.lines.get('/p/a.blood')!]).toEqual([[1, { before: 500, after: 1000 }], [3, { after: 600 }]]);
  });
  test('notices when the run with the samples was disturbed', () => {
    // Pairs that Blood 0.0.28 measured for one demo program.
    const at = (wallMs: number, total: number) => run('a', wallMs, [[1, 100]], total);
    expect(comparable(at(1377.2, 1143), at(1401.8, 1689))).toBe(false);
    expect(comparable(at(1401.8, 1689), at(1404.2, 1167))).toBe(false);
    expect(comparable(at(1407.1, 1200), at(1203.4, 1011))).toBe(true);
    expect(comparable(at(1386.5, 1172), at(288.1, 171))).toBe(true);
    expect(comparable(at(1377.2, 1154), at(3303.6, 2874))).toBe(true);
    expect(comparable(at(2292.4, 1873), at(2482, 2026))).toBe(true);
  });
  test('leaves out dependencies and the standard library', () => {
    const lib = (samples: number) => toRun([{ fn_name: 'std.x', file: 'std/x.blood', line: 3, samples, self_pct: 0 }], 1000, 1000, new Map([['/p/a.blood', '']]), (f) => `/p/${f}`);
    expect(compare(lib(800), lib(100))).toEqual({ lines: new Map(), functions: [] });
  });
  test('adds up inlined copies of a line', () => {
    expect(run('a', 1000, [[1, 100], [1, 200, 'app.g']]).lines.get('/p/a.blood')!.get(1)).toEqual({ ms: 300, samples: 300 });
  });
  test('tells whether the code changed', () => {
    expect(sameSources(new Map([['a', '1']]), new Map([['a', '1']]))).toBe(true);
    expect(sameSources(new Map([['a', '1']]), new Map([['a', '2']]))).toBe(false);
    expect(sameSources(new Map([['a', '1']]), new Map([['b', '1']]))).toBe(false);
  });
});
