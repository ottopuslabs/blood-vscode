/** Turns what `blood profile` and `blood bench` print into records that can be kept, compared and shown. Knows nothing about VS Code. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Change, Comparison, HotLine, Run, comparable, compare, matchLines, toRun } from './profileCompare';

export interface ProfileReport {
  ok: boolean;
  message?: string;
  error?: string;
  note?: string | null;
  diagnostics?: unknown[];
  failure?: { reason: string; verdict?: string } | null;
  summary?: { wall_ms: number; mad_pct?: number | null; heap_allocs?: number | null; heap_bytes?: number | null } | null;
  samples?: { total_samples: number; hot_lines: HotLine[] } | null;
  alloc?: { runtime_sites?: AllocSite[] | null } | null;
}
/** `loc` is `path:line`, relative to the package. */
interface AllocSite { loc: string; count: number; bytes: number; first_non_std?: string | null }

export interface BenchReport {
  ok: boolean;
  message?: string;
  error?: string;
  benchmarks?: { name: string; stats: { median_ns_per_iter: number; p95_ns_per_iter: number; allocs_per_iter: number } }[];
}

export interface Allocs { count: number; bytes: number }
export type By = 'you' | 'agent';
interface Entry { version: 1; at: number; by: By; root: string }

export interface ProfileRecord extends Entry {
  kind: 'profile';
  entry: string;
  args: string[];
  wallMs: number;
  /** How far the timed runs were apart, in percent. */
  spread: number;
  totalSamples: number;
  /** With absolute paths. */
  hot: HotLine[];
  heap?: Allocs;
  /** On the line that allocates. `via` is the package's own function that called the library. */
  sites: ({ file: string; line: number; via?: string } & Allocs)[];
  /** The package's own files as they were, by absolute path. */
  sources: Record<string, string>;
}
export interface BenchRecord extends Entry {
  kind: 'bench';
  name: string;
  medianNs: number;
  allocs: number;
}
export type MeasureRecord = ProfileRecord | BenchRecord;

export class MeasureError extends Error {}

export function profileCommand(entry: string, args: string[]): string[] {
  return ['profile', entry, '--lines', '--alloc', '--limit', '1000', '--no-checksum', '--json', '--', ...args];
}

/** Blood reports real paths, and the editor may have opened the file through a link. */
export function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return file;
  }
}

/** Fetched dependencies live in the package's own `.blood` folder. */
const SKIPPED = /^(?:\..*|node_modules|target)$/;

function walk(top: string, limit: number): string[] | undefined {
  const files: string[] = [], folders = [top];
  for (let i = 0; i < folders.length; i++) {
    if (i > limit) return undefined;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(folders[i], { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.isDirectory() && !SKIPPED.test(e.name)) folders.push(path.join(folders[i], e.name));
      else if (e.isFile() && e.name.endsWith('.blood')) files.push(path.join(folders[i], e.name));
    }
  }
  return files.sort();
}

/** The code you can change: the package's files, and those of the packages beside it in the same workspace or repository. */
export function ownSources(root: string): Record<string, string> {
  let top = root;
  for (let dir = root; dir !== os.homedir(); dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'workspace.blood')) || fs.existsSync(path.join(dir, '.git'))) {
      top = dir;
      break;
    }
    if (dir === path.dirname(dir)) break;
  }
  const out: Record<string, string> = {};
  for (const file of walk(top, 5_000) ?? walk(root, 50_000) ?? []) {
    try {
      out[file] = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
    } catch {
      // Deleted since the listing.
    }
  }
  return out;
}

/** `demo_demo.main` is `demo.main` in the package `demo`. */
function functionName(symbol: string, packageName: string | undefined): string {
  const prefix = packageName && [packageName, packageName.replace(/\W/g, '_')].find((p) => symbol.startsWith(`${p}_`));
  return prefix ? symbol.slice(prefix.length + 1) : symbol;
}

/** What `blood profile` measured, or why it didn't. `root` is a real path, and `sources` are from before the run. */
export function readProfile(report: ProfileReport, about: { root: string; entry: string; args: string[]; by: By; sources: Record<string, string> }): ProfileRecord {
  // Blood 0.0.28 answers `sample_failed` when the program ends before the sampler gets hold of it.
  if (!report.ok && report.failure?.verdict !== 'sample_failed') {
    const diagnostics = report.diagnostics?.filter((d) => typeof d === 'string').slice(0, 5).join('\n');
    throw new MeasureError(report.failure?.reason ?? report.message ?? report.error ?? (diagnostics || 'Blood could not profile this program.'));
  }
  const manifest = about.sources[path.join(about.root, 'package.blood')];
  const packageName = manifest && /\bname:\s*"([^"]+)"/.exec(manifest)?.[1];
  const absolute = (file: string) => path.resolve(about.root, file);
  const sites = (report.alloc?.runtime_sites ?? []).flatMap(({ loc, count, bytes, first_non_std }) => {
    const at = /^(.*):(\d+)$/.exec(loc);
    return at ? [{ file: absolute(at[1]), line: Number(at[2]), count, bytes, via: first_non_std ? functionName(first_non_std, packageName) : undefined }] : [];
  });
  const hot = (report.samples?.hot_lines ?? []).map(({ fn_name, file, line, samples, self_pct }) => ({ fn_name, file: file && absolute(file), line, samples, self_pct }));
  if (!hot.length && !sites.length) {
    throw new MeasureError(report.note ? `No samples: ${report.note}` : 'The program finished too quickly to measure. Give it arguments that keep it busy for about a second.');
  }
  const { summary } = report;
  return {
    version: 1, kind: 'profile', at: Date.now(), ...about, wallMs: summary?.wall_ms ?? 0, spread: summary?.mad_pct ?? 0, totalSamples: report.samples?.total_samples ?? 0,
    hot, sites, heap: summary?.heap_allocs == null ? undefined : { count: summary.heap_allocs, bytes: summary.heap_bytes ?? 0 },
  };
}

export function readBench(report: BenchReport, root: string, by: By): BenchRecord[] {
  if (!report.ok || !report.benchmarks) throw new MeasureError(report.message ?? report.error ?? 'The benchmark did not run.');
  return report.benchmarks.map(({ name, stats }) => ({
    version: 1, kind: 'bench', at: Date.now(), by, root, name, medianNs: stats.median_ns_per_iter, allocs: stats.allocs_per_iter,
  }));
}

export function sameCode(a: ProfileRecord, b: ProfileRecord): boolean {
  const files = Object.keys(a.sources);
  return files.length === Object.keys(b.sources).length && files.every((f) => a.sources[f] === b.sources[f]);
}

function runOf(r: ProfileRecord): Run {
  return toRun(r.hot, r.totalSamples, r.wallMs, new Map(Object.entries(r.sources)), (f) => f);
}

export type Verdict = 'faster' | 'slower' | 'unclear';
/** Two timings of the same code can be a few percent apart, and more on a busy computer. */
export function verdict(before: number, after: number, threshold: number): Verdict {
  const by = (after / before - 1) * 100;
  return !Number.isFinite(by) || Math.abs(by) < threshold ? 'unclear' : by < 0 ? 'faster' : 'slower';
}
export const BENCH_THRESHOLD = 10;
export function profileVerdict(before: ProfileRecord, after: ProfileRecord): Verdict {
  return verdict(before.wallMs, after.wallMs, Math.max(5, 3 * Math.hypot(before.spread, after.spread)));
}
/** A difference that would be clear if the runs had been steady. */
export function tooUneven(before: ProfileRecord, after: ProfileRecord): boolean {
  return profileVerdict(before, after) === 'unclear' && verdict(before.wallMs, after.wallMs, 10) !== 'unclear';
}

export interface LineView {
  percent: number;
  names: Set<string>;
  time?: Change;
  allocs?: Allocs;
  /** What the line allocated before. Only there when it changed. */
  allocsBefore?: Allocs;
}
export interface ProfileView {
  record: ProfileRecord;
  before?: ProfileRecord;
  /** The run with the samples was disturbed in one of the two, so only totals and allocations are compared. */
  disturbed: boolean;
  /** By absolute file, then by 1-based line. */
  lines: Map<string, Map<number, LineView>>;
  functions: Comparison['functions'];
  /** What libraries allocated, by the function of yours that called them. Under '' when Blood couldn't tell. */
  library: { name: string; allocs: Allocs; before?: Allocs }[];
}

const NOTHING: Allocs = { count: 0, bytes: 0 };
const isOwn = (r: ProfileRecord, file: string) => r.sources[file] !== undefined;

function addUp<K>(map: Map<K, Allocs>, key: K, { count, bytes }: Allocs): void {
  const sum = map.get(key) ?? NOTHING;
  map.set(key, { count: sum.count + count, bytes: sum.bytes + bytes });
}

/** Counts are exact, but with threads or random numbers two runs still differ a little. */
function allocsChanged(a: Allocs, b: Allocs): boolean {
  const differs = (x: number, y: number) => Math.abs(x - y) > 0.01 * Math.max(x, y);
  return differs(a.count, b.count) || differs(a.bytes, b.bytes);
}

function allocations(r: ProfileRecord): { lines: Map<string, Map<number, Allocs>>; library: Map<string, Allocs> } {
  const lines = new Map<string, Map<number, Allocs>>(), library = new Map<string, Allocs>();
  for (const s of r.sites) {
    if (!isOwn(r, s.file)) {
      addUp(library, s.via ?? '', s);
      continue;
    }
    if (!lines.has(s.file)) lines.set(s.file, new Map());
    addUp(lines.get(s.file)!, s.line, s);
  }
  return { lines, library };
}

/** Everything there is to show about a profile, next to an earlier one when there is one. */
export function view(record: ProfileRecord, before?: ProfileRecord): ProfileView {
  const out: ProfileView = { record, before, disturbed: false, lines: new Map(), functions: [], library: [] };
  const at = (file: string, line: number) => {
    const byLine = out.lines.get(file) ?? new Map<number, LineView>();
    out.lines.set(file, byLine);
    const known = byLine.get(line) ?? { percent: 0, names: new Set<string>() };
    byLine.set(line, known);
    return known;
  };
  // Rows for one line, such as inlined copies, are added up.
  for (const l of record.hot) {
    if (!l.line || !l.file) continue;
    const entry = at(l.file, l.line);
    entry.percent += l.self_pct;
    entry.names.add(l.fn_name);
  }
  const now = allocations(record);
  for (const [file, lines] of now.lines) for (const [line, allocs] of lines) at(file, line).allocs = allocs;

  if (before && record.hot.length && before.hot.length) {
    const a = runOf(before), b = runOf(record);
    out.disturbed = !comparable(a, b);
    if (!out.disturbed) {
      const { lines, functions } = compare(a, b);
      out.functions = functions;
      for (const [file, changes] of lines) for (const [line, change] of changes) at(file, line).time = change;
    }
  }
  // A profile from before Blood counted allocations has nothing to compare with.
  const old = before?.heap && record.heap ? allocations(before) : undefined;
  if (old) {
    for (const file of new Set([...old.lines.keys(), ...now.lines.keys()])) {
      if (!isOwn(record, file) || !isOwn(before!, file)) continue;
      for (const [line, from] of matchLines(before!.sources[file], record.sources[file])) {
        const was = old.lines.get(file)?.get(from) ?? NOTHING, is = now.lines.get(file)?.get(line) ?? NOTHING;
        if (!allocsChanged(was, is)) continue;
        const entry = at(file, line);
        entry.allocs = is;
        entry.allocsBefore = was;
      }
    }
  }
  for (const name of new Set([...now.library.keys(), ...old?.library.keys() ?? []])) {
    const allocs = now.library.get(name) ?? NOTHING, was = old && (old.library.get(name) ?? NOTHING);
    out.library.push({ name, allocs, before: was && allocsChanged(was, allocs) ? was : undefined });
  }
  out.library.sort((x, y) => y.allocs.bytes - x.allocs.bytes);
  return out;
}

/** Three digits, but never as an exponent: 999.8 would become `1.00e+3`. */
function three(n: number): string {
  return n >= 999.5 ? n.toFixed(0) : n.toPrecision(3);
}
export function duration(ns: number): string {
  for (const [unit, size] of [['s', 1e9], ['ms', 1e6], ['µs', 1e3]] as const) if (ns >= size) return `${three(ns / size)} ${unit}`;
  return ns ? `${three(ns)} ns` : '0';
}
export function byteSize(n: number): string {
  for (const [unit, size] of [['GB', 1e9], ['MB', 1e6], ['kB', 1e3]] as const) if (n >= size) return `${three(n / size)} ${unit}`;
  return `${n} B`;
}
export function counted({ count, bytes }: Allocs): string {
  return count ? `${count.toLocaleString('en-US')} allocation${count === 1 ? '' : 's'}, ${byteSize(bytes)}` : 'no allocations';
}
/** Such as `900,000 → 100 allocations, 1.64 GB → 6.40 kB`. */
export function allocsFromTo(before: Allocs, after: Allocs): string {
  return `${before.count.toLocaleString('en-US')} → ${after.count.toLocaleString('en-US')} allocations, ${byteSize(before.bytes)} → ${byteSize(after.bytes)}`;
}
/** For beside a line of code, where there is little room. */
export function shortAllocs({ allocs, allocsBefore }: { allocs?: Allocs; allocsBefore?: Allocs }): string | undefined {
  return allocs && (allocsBefore ? allocsFromTo(allocsBefore, allocs) : counted(allocs)).replace(/allocation(s?)/, 'alloc$1');
}
/** Such as `(-14%)`, and never a number that chance could explain. */
export function totalChange(before: ProfileRecord | undefined, after: ProfileRecord): string {
  if (!before?.wallMs || !after.wallMs) return '';
  if (tooUneven(before, after)) return ' (too uneven to compare)';
  return profileVerdict(before, after) === 'unclear' ? ' (about the same)' : ` (${percentChange(before.wallMs, after.wallMs)})`;
}
export function heapChanged(before: ProfileRecord | undefined, after: ProfileRecord): boolean {
  return !!before?.heap && !!after.heap && allocsChanged(before.heap, after.heap);
}
/** Such as `430 ms → 166 ms`. */
export function fromTo({ before, after }: Change): string {
  if (before === undefined) return `new, ${duration(after * 1e6)}`;
  return `${duration(before * 1e6)} → ${duration(after * 1e6)}`;
}
export function percentChange(before: number, after: number): string {
  const by = (after / before - 1) * 100;
  return `${by >= 0 ? '+' : ''}${by.toFixed(Math.abs(by) < 10 ? 1 : 0)}%`;
}
export function ago(at: number, now = Date.now()): string {
  const minutes = Math.max(0, Math.round((now - at) / 60_000));
  for (const [unit, size] of [['day', 1440], ['hour', 60], ['minute', 1]] as const) {
    const n = Math.floor(minutes / size);
    if (n) return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
  }
  return 'just now';
}
