#!/usr/bin/env bun
/**
 * Checks the profile comparison with the real `blood`: the same code twice should show next to no changes, an edit should.
 * Usage: bun scripts/compare-profiles.ts <package> <entry> <file to edit> <text> <replacement> [args for the program]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { Run, comparable, compare, toRun } from '../src/profileCompare';

const [from, entry, file, text, replacement, ...args] = process.argv.slice(2);
const blood = process.env.BLOOD_PATH ?? path.join(os.homedir(), '.blood', 'bin', 'blood');
const root = path.join(fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blood-lens-'))), 'package');
fs.cpSync(from, root, { recursive: true, filter: (p) => !/[\\/](?:\.git|node_modules)$/.test(p) });

function profile(): Run {
  const r = spawnSync(blood, ['profile', entry, '--lines', '--limit', '1000', '--no-checksum', '--json', '--', ...args], { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28 });
  const report = JSON.parse(r.stdout);
  if (!report.samples?.hot_lines.length) throw new Error(`No samples: ${r.stdout.slice(0, 600)} ${r.stderr.slice(0, 600)}`);
  const hot = report.samples.hot_lines;
  const listed = hot.reduce((n: number, l: { samples: number }) => n + l.samples, 0);
  console.log(`  ${report.summary.wall_ms} ms, ${listed} of ${report.samples.total_samples} samples on ${hot.length} lines, the smallest has ${hot.at(-1).samples}`);
  const own = (fs.readdirSync(root, { recursive: true }) as string[]).filter((f) => f.endsWith('.blood') && !f.split(path.sep).includes('.blood')).map((f) => path.join(root, f));
  return toRun(hot, report.samples.total_samples, report.summary.wall_ms, new Map(own.map((f) => [f, fs.readFileSync(f, 'utf8')])), (f) => path.resolve(root, f));
}
function show(title: string, a: Run, b: Run): void {
  const ok = comparable(a, b);
  console.log(`${title}: ${a.wallMs} -> ${b.wallMs} ms${ok ? '' : ', not comparable'}`);
  if (!ok) return;
  const { lines, functions } = compare(a, b);
  const ms = (c: { before?: number; after: number }) => `${c.before?.toFixed(1) ?? 'new'} -> ${c.after.toFixed(1)} ms`;
  for (const [f, changes] of lines) for (const [line, c] of changes) console.log(`  line ${path.relative(root, f)}:${line} ${ms(c)}`);
  for (const f of functions) console.log(`  fn ${f.name} ${ms(f.change)}`);
}

const first = profile(), second = profile(), third = profile();
show('same code', first, second);
show('same code', second, third);
const target = path.join(root, file), source = fs.readFileSync(target, 'utf8');
if (!source.includes(text)) throw new Error(`${file} doesn't contain ${text}`);
fs.writeFileSync(target, source.replace(text, replacement));
show('after the edit', third, profile());
fs.rmSync(path.dirname(root), { recursive: true });
