import { afterAll, describe, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { History } from '../src/history';
import { BenchRecord, ProfileRecord, ProfileReport, ago, ownSources, profileVerdict, readProfile, tooUneven, totalChange, view } from '../src/measure';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blood-lens-')));
afterAll(() => fs.rmSync(temp, { recursive: true }));

const SOURCES = { '/p/package.blood': 'Package {\n    name: "my-app"\n}', '/p/a.blood': 'top\nnums.push(i)\nend' };
const report = (sites: [loc: string, count: number, bytes: number, via?: string | null][], more: Partial<ProfileReport> = {}): ProfileReport => ({
  ok: true, summary: { wall_ms: 1000, mad_pct: 0.3, heap_allocs: 1, heap_bytes: 1 }, samples: { total_samples: 0, hot_lines: [] },
  alloc: { runtime_sites: sites.map(([loc, count, bytes, first_non_std = null]) => ({ loc, count, bytes, first_non_std })) }, ...more,
});
const record = (r: ProfileReport, sources: Record<string, string> = SOURCES): ProfileRecord => readProfile(r, { root: '/p', entry: 'app.main', args: [], by: 'you', sources });

describe('allocations', () => {
  test('adds up the rows of one line, and keeps libraries apart', () => {
    const v = view(record(report([['a.blood:2', 5, 40], ['a.blood:2', 7, 60], ['std/vec.blood:42', 3, 30, 'my_app_app.main'], ['std/map.blood:1', 2, 90], ['std/vec.blood:9', 1, 1, 'app.util.tiny']])));
    expect(v.lines.get('/p/a.blood')!.get(2)).toEqual({ percent: 0, names: new Set(), allocs: { count: 12, bytes: 100 } });
    expect(v.library).toEqual([
      { name: '', allocs: { count: 2, bytes: 90 }, before: undefined },
      { name: 'app.main', allocs: { count: 3, bytes: 30 }, before: undefined },
      { name: 'app.util.tiny', allocs: { count: 1, bytes: 1 }, before: undefined },
    ]);
  });
  test('compares them after the line moved, also when they are gone', () => {
    const before = record(report([['a.blood:2', 900, 9000], ['a.blood:3', 5, 50]]));
    const moved = { ...SOURCES, '/p/a.blood': 'new\ntop\nnums.push(i)\nend' };
    const v = view(record(report([['a.blood:4', 5, 50]]), moved), before);
    expect([...v.lines.get('/p/a.blood')!]).toEqual([
      [4, { percent: 0, names: new Set(), allocs: { count: 5, bytes: 50 } }],
      [3, { percent: 0, names: new Set(), allocs: { count: 0, bytes: 0 }, allocsBefore: { count: 900, bytes: 9000 } }],
    ]);
  });
  test('are there when the program was too short for samples', () => {
    expect(record(report([['a.blood:2', 1, 8]], { ok: false, failure: { reason: 'x', verdict: 'sample_failed' } })).sites).toHaveLength(1);
    expect(() => record(report([], { note: '0 samples captured' }))).toThrow('0 samples captured');
  });
});

test('reports what the compiler said', () => {
  expect(() => record({ ok: false, diagnostics: ['[check] rejected type_mismatch: no'] })).toThrow('type_mismatch');
});

test('calls a change clear only when it is larger than the noise', () => {
  const at = (wall_ms: number, mad_pct = 0.3) => record(report([['a.blood:2', 1, 8]], { summary: { wall_ms, mad_pct } }));
  expect(profileVerdict(at(1420), at(1230))).toBe('faster');
  expect(profileVerdict(at(1000), at(1040))).toBe('unclear');
  expect(profileVerdict(at(1000, 8), at(800, 8))).toBe('unclear');
  expect(profileVerdict(at(1000), at(1100))).toBe('slower');
  expect(totalChange(at(1220), at(1170))).toBe(' (about the same)');
  expect(totalChange(at(1420), at(1230))).toBe(' (-13%)');
});

test('does not call a large difference small when the runs varied too much', () => {
  const at = (wall_ms: number, mad_pct = 0.3) => record(report([['a.blood:2', 1, 8]], { summary: { wall_ms, mad_pct } }));
  expect(tooUneven(at(3160, 20), at(959, 20))).toBe(true);
  expect(tooUneven(at(1000, 20), at(1040, 20))).toBe(false);
  expect(tooUneven(at(1420), at(1230))).toBe(false);
  expect(totalChange(at(3160, 20), at(959, 20))).toBe(' (too uneven to compare)');
});

test('finds the sources of the package, without dependencies', () => {
  const root = path.join(temp, 'repo', 'app');
  for (const f of ['app/package.blood', 'app/src/a.blood', 'app/.blood/deps/x.blood', 'app/target/y.blood', 'lib/b.blood', '.git/HEAD']) {
    fs.mkdirSync(path.dirname(path.join(temp, 'repo', f)), { recursive: true });
    fs.writeFileSync(path.join(temp, 'repo', f), 'x');
  }
  expect(Object.keys(ownSources(root)).map((f) => path.relative(root, f))).toEqual(['package.blood', 'src/a.blood', '../lib/b.blood']);
});

describe('history', () => {
  const profile = (at: number, code: string, more: Partial<ProfileRecord> = {}): ProfileRecord => ({ ...record(report([['a.blood:2', 1, 8]]), { ...SOURCES, '/p/a.blood': code }), at, ...more });
  test('finds the last profile of other code after a restart', () => {
    const folder = path.join(temp, 'one'), history = new History(folder);
    const old = profile(1e12, 'old'), again = profile(1e12 + 2, 'new', { by: 'agent' }), last = profile(1e12 + 3, 'new');
    for (const r of [old, profile(1e12 + 1, 'other', { args: ['--big'] }), again, last]) history.add(r);
    const reopened = new History(folder);
    expect(reopened.before(last)).toEqual(old);
    expect(reopened.before(old)).toBeUndefined();
    expect(reopened.latest(old)).toEqual(last);
    expect(reopened.profiles('/elsewhere')).toEqual([]);
  });
  test('survives a damaged file', () => {
    const folder = path.join(temp, 'two'), history = new History(folder);
    history.add(profile(1e12, 'a'));
    fs.writeFileSync(path.join(folder, fs.readdirSync(folder)[0]), 'no');
    expect(new History(folder).profiles('/p')).toEqual([]);
  });
  test('keeps the newest ones and one a day before that', () => {
    const history = new History(path.join(temp, 'three'));
    const noon = new Date().setHours(12, 0, 0, 0), day = 86_400_000;
    const bench = (at: number): BenchRecord => ({ version: 1, kind: 'bench', at, by: 'you', root: '/p', name: 'app.b', medianNs: 1, allocs: 0 });
    history.add(bench(noon - 200 * day));
    for (let i = 0; i < 5; i++) history.add(bench(noon - 2 * day + i));
    for (let i = 0; i < 30; i++) history.add(bench(noon + i));
    expect(history.benches('/p').map((b) => b.at).slice(30)).toEqual([noon - 2 * day + 4]);
  });
});

test('says how long ago', () => {
  expect([0, 60e3, 3 * 3600e3, 50 * 3600e3].map((d) => ago(1e12 - d, 1e12))).toEqual(['just now', '1 minute ago', '3 hours ago', '2 days ago']);
});
