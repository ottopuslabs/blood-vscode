#!/usr/bin/env bun
/**
 * Checks the extension's assumptions against the real compiler, on a throwaway copy of a Blood package:
 * the commands it runs, and that a rename leaves code that still compiles.
 * Usage: bun test/compiler.ts <package folder> [renames to try, or `all`]
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { walk } from '../src/lang/parser';
import { bindingsOf } from '../src/lang/scope';
import { BloodWorkspace, Edit, Target, qualified } from '../src/lang/workspace';

const from = path.resolve(process.argv[2] ?? '.');
const tries = process.argv[3] === 'all' ? Infinity : Number(process.argv[3] ?? 40);
const blood = process.env.BLOOD_PATH ?? path.join(os.homedir(), '.blood', 'bin', 'blood');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'blood-tools-'));
const root = path.join(temp, path.basename(from));
fs.cpSync(from, root, { recursive: true, filter: (p) => !/[\\/](?:\.git|node_modules|dist)$/.test(p) });

const run = (...args: string[]) => {
  const r = spawnSync(blood, args, { cwd: root, encoding: 'utf8', maxBuffer: 1 << 28, timeout: 120_000 });
  try {
    return JSON.parse(r.stdout);
  } catch {
    return { ok: false, message: (r.stderr || r.stdout || String(r.error)).slice(0, 400) };
  }
};
let failed = 0;
const report = (name: string, ok: boolean, detail = '') => {
  if (!ok) failed++;
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail ? `: ${detail}` : ''}`);
};

const ws = new BloodWorkspace();
const reload = () => {
  for (const name of fs.readdirSync(root, { recursive: true }) as string[]) {
    if (!name.endsWith('.blood')) continue;
    ws.set(name, fs.readFileSync(path.join(root, name), 'utf8'), name.split(path.sep).includes('.blood'));
  }
};

const first = run('check', '--json');
report('the package compiles', first.ok === true, first.message ?? first.diagnostics?.[0] ?? '');
reload();

const std = run('map', '--all', '--json', 'std.*');
report('standard library signatures', Array.isArray(std) && std.length > 500, Array.isArray(std) ? `${std.length} declarations` : JSON.stringify(std).slice(0, 300));
if (Array.isArray(std)) {
  const file = ws.set('std', std.filter((d) => d.sig && d.kind !== 'test' && d.kind !== 'impl' && !d.sig.startsWith('priv')).map((d) => d.sig.replace(/\s*\n\s*/g, ' ')).join('\n'), true);
  report('  of which parsed', file.parsed.decls.length > 5000, `${file.parsed.decls.length}`);
  for (const [type, method] of [['str', 'trim'], ['Vec<u64>', 'len'], ['Option<u64>', 'is_some']]) {
    report(`  ${type} has .${method}()`, ws.members(type, 'x').some((m) => m.decl.simple === method));
  }
}

const own = [...ws.files.values()].filter((f) => !f.library);
const tests = own.flatMap((f) => f.parsed.decls.filter((d) => d.kind === 'test').map((d) => `${d.namespace}.${d.name}`));
const listed = run('test', '--list', '--json');
const names = new Set((listed.choices ?? []).map((c: { name: string }) => c.name));
report('test names match the compiler\'s', names.size > 0 && tests.length === names.size && tests.every((t) => names.has(t)),
  `${tests.length} here, ${names.size} there; ${tests.filter((t) => !names.has(t)).slice(0, 3).join(' | ')}`);
if (tests.length > 1) {
  const two = run('test', '--json', tests[0], tests[1]);
  report('running two tests by name', two.choices?.length === 2, two.message ?? JSON.stringify(two.choices?.map((c: { name: string }) => c.name) ?? two).slice(0, 300));
}
const withTests = own.find((f) => f.parsed.decls.some((d) => d.kind === 'test'));
if (withTests) {
  const lint = run('lint', '--json', `./${withTests.id}`);
  report('linting one file', Array.isArray(lint.findings), lint.message ?? `${lint.findings?.length} findings`);
}

// Renames: every kind of name, spread over the package. Each one must still pass `blood check`.
const targets: { what: string; target: Target }[] = [];
for (const file of own) {
  for (const decl of walk(file.parsed.decls)) {
    if (decl.kind === 'test' || decl.kind === 'impl' || decl.simple === 'main' || decl.attributes.some((a) => a.startsWith('@export'))) continue;
    targets.push({ what: `${decl.kind} ${qualified(decl)}`, target: { kind: 'decls', decls: [{ file, decl }], certain: true } });
  }
  for (const decl of file.parsed.decls) {
    for (const list of bindingsOf(file.parsed, decl).values()) {
      for (const binding of list) targets.push({ what: `local ${binding.name} in ${qualified(decl)}`, target: { kind: 'local', file, binding } });
    }
  }
}
const kinds = new Map<string, typeof targets>();
for (const t of targets) kinds.set(t.what.split(' ')[0], [...kinds.get(t.what.split(' ')[0]) ?? [], t]);
const picked: typeof targets = [];
for (const list of kinds.values()) {
  const share = Math.max(1, Math.ceil(tries / kinds.size));
  for (let i = 0; i < share && i < list.length; i++) picked.push(list[Math.floor((i + 0.5) * list.length / Math.min(share, list.length))]);
}
let renamed = 0;
let refused = 0;
let settled = 0;
for (const { what, target } of picked) {
  const old = target.kind === 'local' ? target.binding.name : target.decls[0].decl.simple;
  const to = /^[A-Z]/.test(old) ? (/^[A-Z0-9_]+$/.test(old) ? `${old}_ZZ` : `${old}Zz`) : `${old.replace(/^r#/, '')}_zz`;
  const result = ws.rename(target, to);
  if (typeof result === 'string') {
    refused++;
    console.log(`     refused ${what}: ${result}`);
    continue;
  }
  const { edits, unsure } = result;
  const byFile = new Map<string, Edit[]>();
  for (const e of edits) byFile.set(e.file.id, [...byFile.get(e.file.id) ?? [], e]);
  for (const [id, list] of byFile) {
    let text = list[0].file.parsed.source;
    for (const e of list.sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
    fs.writeFileSync(path.join(root, id), text);
  }
  const check = run('check', '--json');
  // The extension asks the compiler too when it isn't sure, and refuses when the answer is no.
  if (unsure && check.ok !== true) {
    refused++;
    console.log(`     refused ${what}: ${unsure} unclear uses`);
  } else if (check.ok === true) {
    renamed++;
    if (unsure) settled++;
  } else report(`rename ${what} to ${to}`, false, (check.diagnostics?.[0] ?? check.message ?? '').slice(0, 300));
  for (const [id, list] of byFile) fs.writeFileSync(path.join(root, id), list[0].file.parsed.source);
}
console.log(`${renamed} renames compile (${settled} only the compiler could confirm), ${refused} refused.`);
console.log(failed ? `${failed} failed` : 'All passed.');
fs.rmSync(temp, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
