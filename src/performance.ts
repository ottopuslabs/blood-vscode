import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { qualified } from './lang/workspace';
import { LanguageIndex } from './languageIndex';
import { Positions, SELECTOR } from './providers';
import { packageRoot, reportError, runBloodJson } from './toolchain';

interface HotLine { fn_name: string; file: string; line: number; samples: number; self_pct: number }
interface ProfileReport {
  ok: boolean;
  message?: string;
  error?: string;
  note?: string | null;
  failure?: { reason: string; verdict?: string } | null;
  summary?: { wall_ms: number; heap_allocs?: number | null; heap_bytes?: number | null } | null;
  samples?: { total_samples: number; hot_lines: HotLine[] } | null;
}
interface BenchReport {
  ok: boolean;
  message?: string;
  error?: string;
  benchmarks?: { name: string; stats: { median_ns_per_iter: number; p95_ns_per_iter: number; allocs_per_iter: number } }[];
}

const STEPS = [1, 5, 15, 30];

export function splitArgs(text: string): string[] {
  return [...text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1]?.replace(/\\(.)/g, '$1') ?? m[2] ?? m[3]);
}

export function duration(ns: number): string {
  for (const [unit, size] of [['s', 1e9], ['ms', 1e6], ['µs', 1e3]] as const) if (ns >= size) return `${(ns / size).toPrecision(3)} ${unit}`;
  return `${ns.toPrecision(3)} ns`;
}

/** Blood reports real paths, and the editor may have opened the file through a link. */
function realPath(file: string): string {
  try {
    return fs.realpathSync.native(file);
  } catch {
    return file;
  }
}

/** Percentages by file and line. Rows for one line, such as inlined copies, are added up. */
export function heatByLine(lines: HotLine[], root: string): Map<string, Map<number, { percent: number; names: Set<string> }>> {
  const out = new Map<string, Map<number, { percent: number; names: Set<string> }>>();
  for (const l of lines) {
    if (!l.line || !l.file) continue;
    const file = path.resolve(root, l.file);
    const byLine = out.get(file) ?? new Map<number, { percent: number; names: Set<string> }>();
    const entry = byLine.get(l.line) ?? { percent: 0, names: new Set<string>() };
    entry.percent += l.self_pct;
    entry.names.add(l.fn_name);
    byLine.set(l.line, entry);
    out.set(file, byLine);
  }
  return out;
}

export function registerPerformance(context: vscode.ExtensionContext, index: LanguageIndex): vscode.Disposable {
  const positions = new Positions();
  const lensesChanged = new vscode.EventEmitter<void>();
  const results = new Map<string, { median: number; previous?: number; allocs: number }>();
  const decorations = STEPS.map((_, i) => vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: `rgba(224, 49, 49, ${[0.06, 0.13, 0.22, 0.34][i]})`,
    overviewRulerColor: `rgba(224, 49, 49, ${[0.3, 0.5, 0.75, 1][i]})`,
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    after: { margin: '0 0 0 3em', color: new vscode.ThemeColor('editorCodeLens.foreground') },
  }));
  let heat = new Map<string, Map<number, { percent: number; names: Set<string> }>>();
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  status.command = 'blood.clearProfile';
  status.tooltip = 'Clear the Blood profile';

  const paint = (editor: vscode.TextEditor) => {
    const groups: vscode.DecorationOptions[][] = STEPS.map(() => []);
    for (const [line, { percent, names }] of heat.get(realPath(editor.document.uri.fsPath)) ?? []) {
      const step = STEPS.filter((s) => percent >= s).length - 1;
      if (step < 0 || line > editor.document.lineCount) continue;
      groups[step].push({
        range: editor.document.lineAt(line - 1).range,
        hoverMessage: `${percent.toFixed(1)}% of the time was spent on this line, in ${[...names].map((n) => `\`${n}\``).join(', ')}`,
        renderOptions: { after: { contentText: `${percent.toFixed(1)}%` } },
      });
    }
    decorations.forEach((d, i) => editor.setDecorations(d, groups[i]));
  };
  const paintAll = () => vscode.window.visibleTextEditors.forEach(paint);
  const clear = () => {
    heat = new Map();
    status.hide();
    paintAll();
  };

  const profile = async (entry?: string, root?: string) => {
    await index.sync();
    if (!entry || !root) {
      const mains = [...index.workspace.files.values()].filter((f) => !f.library && f.id.startsWith('file:'))
        .flatMap((f) => f.parsed.decls.filter((d) => d.kind === 'fn' && d.name === 'main')
          .map((d) => ({ label: qualified(d), description: vscode.workspace.asRelativePath(vscode.Uri.parse(f.id)), root: packageRoot(vscode.Uri.parse(f.id)) })));
      const pick = mains.length === 1 ? mains[0] : await vscode.window.showQuickPick(mains, { title: 'What should Blood profile?' });
      if (!pick?.root) {
        if (!mains.length) void vscode.window.showWarningMessage('There is no `main` function to profile in this workspace.');
        return;
      }
      entry = pick.label;
      root = pick.root;
    }
    const remember = `blood.profileArgs:${root}:${entry}`;
    const args = await vscode.window.showInputBox({
      title: `Profile ${entry}`, prompt: 'Arguments for the program. Pick a run that takes at least a few hundred milliseconds.', value: context.workspaceState.get(remember, ''),
    });
    if (args === undefined) return;
    await context.workspaceState.update(remember, args);
    await vscode.workspace.saveAll(false);
    const cwd = root;
    const report = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Profiling ${entry}`, cancellable: true },
      (_, token) => runBloodJson<ProfileReport>(['profile', entry!, '--lines', '--no-checksum', '--json', '--', ...splitArgs(args)], cwd, token));
    // Blood 0.0.28 answers `sample_failed` when the program ends before the sampler gets hold of it.
    const tooShort = report.failure?.verdict === 'sample_failed';
    if (!report.ok && !tooShort) throw new Error(report.failure?.reason ?? report.message ?? report.error ?? 'Blood could not profile this program.');
    if (!report.samples?.hot_lines.length) {
      clear();
      void vscode.window.showWarningMessage(report.note ? `No samples: ${report.note}` : 'The program finished too quickly to measure. Give it arguments that keep it busy for about a second.');
      return;
    }
    heat = heatByLine(report.samples.hot_lines, realPath(cwd));
    const ms = report.summary?.wall_ms;
    status.text = `$(flame) ${ms === undefined ? 'Profile' : duration(ms * 1e6)}${report.summary?.heap_allocs == null ? '' : ` · ${report.summary.heap_allocs} allocations`}`;
    status.show();
    paintAll();
    interface Pick extends vscode.QuickPickItem { file: string; line: number; percent: number }
    const rows: Pick[] = [...heat].flatMap(([file, lines]) => [...lines].map(([line, h]) => ({
      label: `${h.percent.toFixed(1)}%`, description: `${path.relative(realPath(cwd), file)}:${line}`, detail: [...h.names].join(', '), file, line, percent: h.percent,
    }))).sort((a, b) => b.percent - a.percent);
    // Your own lines come first: those are the ones you can change.
    const isOwn = (p: Pick) => !path.relative(realPath(cwd), p.file).startsWith('..') && fs.existsSync(p.file);
    const group = (label: string, list: Pick[]): Pick[] => list.length
      ? [{ label: `${label}: ${list.reduce((sum, p) => sum + p.percent, 0).toFixed(0)}%`, kind: vscode.QuickPickItemKind.Separator, file: '', line: 0, percent: 0 }, ...list.slice(0, 50)] : [];
    const go = await vscode.window.showQuickPick([...group('This package', rows.filter(isOwn)), ...group('Dependencies and standard library', rows.filter((p) => !isOwn(p)))], { title: 'Where the time went', matchOnDescription: true, matchOnDetail: true });
    if (go && !fs.existsSync(go.file)) {
      void vscode.window.showInformationMessage(`${go.description} is part of the standard library, so there is no file to open here.`);
      return;
    }
    if (go) await vscode.window.showTextDocument(vscode.Uri.file(go.file), { selection: new vscode.Range(go.line - 1, 0, go.line - 1, 0) });
  };

  const bench = async (name: string, root: string) => {
    await vscode.workspace.saveAll(false);
    const report = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Running ${name}` },
      () => runBloodJson<BenchReport>(['bench', '--json', name], root));
    if (!report.ok || !report.benchmarks) throw new Error(report.message ?? report.error ?? 'The benchmark did not run.');
    for (const b of report.benchmarks) {
      results.set(`${root}#${b.name}`, { median: b.stats.median_ns_per_iter, previous: results.get(`${root}#${b.name}`)?.median, allocs: b.stats.allocs_per_iter });
    }
    lensesChanged.fire();
  };

  const guard = <A extends unknown[]>(what: string, f: (...args: A) => Promise<void>) => (...args: A) => f(...args).catch((e) => reportError(what, e));

  return vscode.Disposable.from(
    lensesChanged, status, ...decorations,
    vscode.commands.registerCommand('blood.profile', guard('Blood profile', profile)),
    vscode.commands.registerCommand('blood.clearProfile', clear),
    vscode.commands.registerCommand('blood.runBenchmark', guard('Blood benchmark', bench)),
    vscode.window.onDidChangeVisibleTextEditors(paintAll),
    // Line numbers stop matching once the file changes.
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length && heat.delete(realPath(e.document.uri.fsPath))) paintAll();
    }),
    vscode.languages.registerCodeLensProvider(SELECTOR, {
      onDidChangeCodeLenses: lensesChanged.event,
      provideCodeLenses(document) {
        const root = packageRoot(document.uri);
        if (!root || !vscode.workspace.getConfiguration('blood', document.uri).get<boolean>('codeLens.enabled', true)) return [];
        const file = index.file(document);
        const out: vscode.CodeLens[] = [];
        for (const d of file.parsed.decls) {
          if (d.kind !== 'fn') continue;
          const range = positions.range(file, d.nameStart, d.nameEnd);
          const name = qualified(d);
          if (d.name === 'main') {
            out.push(
              new vscode.CodeLens(range, { title: '$(play) Run', command: 'blood.run', arguments: [name, root] }),
              new vscode.CodeLens(range, { title: '$(debug-alt) Debug', command: 'blood.debug', arguments: [name, root] }),
              new vscode.CodeLens(range, { title: '$(flame) Profile', command: 'blood.profile', arguments: [name, root] }));
          } else if (/^bench_/.test(d.simple) && !d.isPrivate && /\bBencher\b/.test(d.params?.[0]?.type ?? '')) {
            const last = results.get(`${root}#${name}`);
            out.push(new vscode.CodeLens(range, { title: '$(dashboard) Run benchmark', command: 'blood.runBenchmark', arguments: [name, root] }));
            if (last) {
              const change = last.previous ? (last.median / last.previous - 1) * 100 : undefined;
              const compared = change === undefined ? '' : ` (${change >= 0 ? '+' : ''}${change.toFixed(1)}% from the last run)`;
              out.push(new vscode.CodeLens(range, {
                title: `${duration(last.median)} per iteration${compared} · ${Number(last.allocs.toFixed(2))} allocations`, command: '',
              }));
            }
          }
        }
        return out;
      },
    }),
  );
}
