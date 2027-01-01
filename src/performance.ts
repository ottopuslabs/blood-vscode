import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { History } from './history';
import { qualified } from './lang/workspace';
import { LanguageIndex, isLibraryPath } from './languageIndex';
import {
  Allocs, BenchReport, LineView, ProfileRecord, ProfileReport, ProfileView, ago, allocsFromTo, counted, duration, fromTo, ownSources, percentChange,
  heapChanged, profileCommand, readBench, readProfile, realPath, shortAllocs, totalChange, view as viewOf,
} from './measure';
import { Change } from './profileCompare';
import { Positions, SELECTOR } from './providers';
import { packageRoot, reportError, runBloodJson } from './toolchain';

const STEPS = [1, 5, 15, 30];

export function splitArgs(text: string): string[] {
  return [...text.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)].map((m) => m[1]?.replace(/\\(.)/g, '$1') ?? m[2] ?? m[3]);
}

export function registerPerformance(context: vscode.ExtensionContext, index: LanguageIndex, history: History): vscode.Disposable {
  const positions = new Positions();
  const lensesChanged = new vscode.EventEmitter<void>();
  const decorations = STEPS.map((_, i) => vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: `rgba(224, 49, 49, ${[0.06, 0.13, 0.22, 0.34][i]})`,
    overviewRulerColor: `rgba(224, 49, 49, ${[0.3, 0.5, 0.75, 1][i]})`,
    overviewRulerLane: vscode.OverviewRulerLane.Right,
    after: { margin: '0 0 0 3em', color: new vscode.ThemeColor('editorCodeLens.foreground') },
  }));
  // A line that allocates, or got so much faster that it isn't hot any more.
  const plain = vscode.window.createTextEditorDecorationType({ after: { margin: '0 0 0 3em', color: new vscode.ThemeColor('editorCodeLens.foreground') } });
  const FASTER = new vscode.ThemeColor('charts.green'), SLOWER = new vscode.ThemeColor('charts.red');
  let shown: ProfileView | undefined;
  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 90);
  status.command = 'blood.clearProfile';
  status.tooltip = 'Clear the Blood profile';

  const colorOf = ({ time, allocs, allocsBefore }: LineView) => {
    if (time) return time.before === undefined ? undefined : time.after < time.before ? FASTER : SLOWER;
    if (!allocsBefore || !allocs) return undefined;
    return (allocs.bytes - allocsBefore.bytes || allocs.count - allocsBefore.count) < 0 ? FASTER : SLOWER;
  };
  const memory = ({ allocs, allocsBefore }: { allocs?: Allocs; allocsBefore?: Allocs }) => allocs && (allocsBefore ? allocsFromTo(allocsBefore, allocs) : counted(allocs));

  const paint = (editor: vscode.TextEditor) => {
    const groups: vscode.DecorationOptions[][] = STEPS.map(() => []);
    const rest: vscode.DecorationOptions[] = [];
    const file = realPath(editor.document.uri.fsPath);
    const source = shown?.record.sources[file];
    // Line numbers only fit the code that ran. Undoing an edit brings them back.
    const fits = source === undefined || source === editor.document.getText();
    for (const [line, l] of (fits && shown?.lines.get(file)) || []) {
      const step = STEPS.filter((s) => l.percent >= s).length - 1;
      if (line > editor.document.lineCount) continue;
      const time = l.time && (step >= 0 || l.time.before !== undefined) ? fromTo(l.time) : undefined;
      const parts = [step >= 0 ? `${l.percent.toFixed(1)}%` : undefined, time, shortAllocs(l)].filter((p) => p !== undefined);
      if (!parts.length) continue;
      const color = colorOf(l);
      const hover = [
        l.names.size ? `${l.percent.toFixed(1)}% of the time was spent on this line, in ${[...l.names].map((n) => `\`${n}\``).join(', ')}` : undefined,
        time && `Since your last change: ${time}`,
        l.allocs && `In one run, this line made ${counted(l.allocs)}${l.allocsBefore ? `. Before: ${counted(l.allocsBefore)}` : ''}`,
      ].filter((p) => p).join('\n\n');
      (step >= 0 ? groups[step] : rest).push({
        range: editor.document.lineAt(line - 1).range,
        hoverMessage: hover,
        renderOptions: { after: { contentText: parts.join(' · '), ...color && { color } } },
      });
    }
    editor.setDecorations(plain, rest);
    decorations.forEach((d, i) => editor.setDecorations(d, groups[i]));
  };
  const paintAll = () => vscode.window.visibleTextEditors.forEach(paint);
  const clear = () => {
    shown = undefined;
    status.hide();
    paintAll();
  };

  const show = (view: ProfileView) => {
    shown = view;
    const { record, before } = view;
    status.text = `$(flame) ${record.wallMs ? duration(record.wallMs * 1e6) : 'Profile'}${totalChange(before, record)}${record.heap ? ` · ${counted(record.heap)}` : ''}`;
    status.tooltip = `${[record.entry, ...record.args].join(' ')}, profiled ${ago(record.at)}${record.by === 'agent' ? ' by an agent' : ''}${before ? `, compared with ${ago(before.at)}` : ''}. Click to clear.`;
    status.show();
    paintAll();
  };

  /** The lines and functions of a profile, to jump to. */
  const listLines = async (view: ProfileView) => {
    const { record, before } = view;
    const root = record.root, title = totalChange(before, record);
    interface Pick extends vscode.QuickPickItem { file: string; line: number }
    const all = [...view.lines].flatMap(([file, lines]) => [...lines].map(([line, l]) => ({ file, line, l })));
    const place = (file: string, line: number) => `${path.relative(root, file)}:${line}`;
    // Your own lines come first: those are the ones you can change.
    const isOwn = (file: string) => record.sources[file] !== undefined && !isLibraryPath(vscode.Uri.file(file).path);
    const group = (label: string, list: Pick[]): Pick[] => list.length ? [{ label, kind: vscode.QuickPickItemKind.Separator, file: '', line: 0 }, ...list] : [];
    const byTime = (own: boolean) => all.filter((x) => x.l.names.size && isOwn(x.file) === own).sort((a, b) => b.l.percent - a.l.percent);
    const timeGroup = (label: string, rows: typeof all) => group(`${label}: ${rows.reduce((sum, x) => sum + x.l.percent, 0).toFixed(0)}% of the time`, rows.slice(0, 50)
      .map(({ file, line, l }) => ({ label: `${l.percent.toFixed(1)}%`, description: place(file, line), detail: [...l.names].join(', '), file, line })));
    const arrow = (down: boolean) => `$(arrow-${down ? 'down' : 'up'})`;
    const functions = view.functions.slice(0, 10).map(({ name, change }: { name: string; change: Change }): Pick => {
      const hottest = byTime(true).concat(byTime(false)).find((x) => x.l.names.has(name));
      return { label: `${arrow(change.after < change.before!)} ${fromTo(change)}`, description: name, file: hottest?.file ?? '', line: hottest?.line ?? 0 };
    });
    const bytes = (a?: Allocs) => a?.bytes ?? 0;
    const allocsChanged = all.filter((x) => x.l.allocsBefore).sort((a, b) => Math.abs(bytes(b.l.allocs) - bytes(b.l.allocsBefore)) - Math.abs(bytes(a.l.allocs) - bytes(a.l.allocsBefore))).slice(0, 10)
      .map(({ file, line, l }): Pick => ({ label: `${arrow(colorOf({ ...l, time: undefined }) === FASTER)} ${memory(l)}`, description: place(file, line), file, line }));
    const allocating = all.filter((x) => x.l.allocs?.count).sort((a, b) => bytes(b.l.allocs) - bytes(a.l.allocs)).slice(0, 50)
      .map(({ file, line, l }): Pick => ({ label: counted(l.allocs!), description: place(file, line), file, line }));
    const libraries = view.library.filter((l) => l.allocs.count).slice(0, 20).map(({ name, allocs }): Pick => {
      const to = name ? declaration(name, root) : undefined;
      return { label: counted(allocs), description: name ? `called from ${name}` : 'Blood couldn\'t tell who called', file: to?.file ?? '', line: to?.line ?? 0 };
    });
    const go = await vscode.window.showQuickPick([
      ...group(before ? `Compared with ${ago(before.at)}` : '', [...functions, ...allocsChanged]),
      ...timeGroup('This package', byTime(true)),
      ...group('Allocations in this package', allocating),
      ...group('Allocations in libraries', libraries),
      ...timeGroup('Dependencies and standard library', byTime(false)),
    ], {
      title: `Where the time and memory went${title}`, matchOnDescription: true, matchOnDetail: true,
      placeHolder: view.disturbed ? 'One of the two runs was disturbed, so their times by line aren\'t compared. Profile again to retry.' : undefined,
    });
    if (!go?.file) return;
    if (!fs.existsSync(go.file)) {
      void vscode.window.showInformationMessage(`${go.description} is part of the standard library, so there is no file to open here.`);
      return;
    }
    // A file opened through a link is already open under another path.
    const open = vscode.workspace.textDocuments.find((d) => d.uri.scheme === 'file' && realPath(d.uri.fsPath) === go.file);
    await vscode.window.showTextDocument(open?.uri ?? vscode.Uri.file(go.file), { selection: new vscode.Range(go.line - 1, 0, go.line - 1, 0) });
  };

  const declaration = (name: string, root: string) => {
    for (const f of index.workspace.files.values()) {
      if (f.library || !f.id.startsWith('file:')) continue;
      const d = f.parsed.decls.find((x) => x.kind === 'fn' && qualified(x) === name);
      const file = d && realPath(vscode.Uri.parse(f.id).fsPath);
      if (d && file && !path.relative(root, file).startsWith('..')) return { file, line: f.parsed.source.slice(0, d.nameStart).split('\n').length };
    }
    return undefined;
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
    const about = { root: realPath(root), entry, args: splitArgs(args), by: 'you' as const, sources: ownSources(realPath(root)) };
    const cwd = root;
    const report = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Profiling ${entry}`, cancellable: true },
      (_, token) => runBloodJson<ProfileReport>(profileCommand(about.entry, about.args), cwd, token));
    let record: ProfileRecord;
    try {
      record = readProfile(report, about);
    } catch (error) {
      clear();
      throw error;
    }
    history.add(record);
    const view = viewOf(record, history.before(record));
    show(view);
    await listLines(view);
  };

  const roots = () => [...new Set([...index.workspace.files.values()].filter((f) => !f.library && /^file:.*\/(?:package|workspace)\.blood$/.test(f.id))
    .map((f) => realPath(path.dirname(vscode.Uri.parse(f.id).fsPath))))];

  const showHistory = async () => {
    await index.sync();
    const items = roots().flatMap((root) => history.profiles(root)).sort((a, b) => b.at - a.at).map((record) => {
      const before = history.before(record);
      return {
        label: `$(flame) ${duration(record.wallMs * 1e6)}${totalChange(before, record)}`,
        description: `${[record.entry, ...record.args].join(' ')} · ${ago(record.at)}${record.by === 'agent' ? ' · by an agent' : ''}`,
        detail: record.heap && counted(record.heap), record, before,
      };
    });
    if (!items.length) {
      void vscode.window.showInformationMessage('Nothing has been profiled yet. Click Profile above `main` to start.');
      return;
    }
    const pick = await vscode.window.showQuickPick(items, { title: 'Profile history', placeHolder: 'Pick an earlier profile to compare the latest one with', matchOnDescription: true });
    if (!pick) return;
    const latest = history.latest(pick.record);
    const view = latest.at === pick.record.at ? viewOf(latest, pick.before) : viewOf(latest, pick.record);
    show(view);
    await listLines(view);
  };

  const bench = async (name: string, root: string) => {
    await vscode.workspace.saveAll(false);
    const report = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Window, title: `Running ${name}` },
      () => runBloodJson<BenchReport>(['bench', '--json', name], root));
    for (const record of readBench(report, realPath(root), 'you')) history.add(record);
    lensesChanged.fire();
  };

  const benchHistory = async (name: string, root: string) => {
    const runs = history.benches(realPath(root), name);
    await vscode.window.showQuickPick(runs.map((r, i) => ({
      label: `$(dashboard) ${duration(r.medianNs)}${runs[i + 1] ? ` (${percentChange(runs[i + 1].medianNs, r.medianNs)})` : ''}`,
      description: `${Number(r.allocs.toFixed(2))} allocations · ${ago(r.at)}${r.by === 'agent' ? ' · by an agent' : ''}`,
    })), { title: `${name}, per iteration` });
  };

  /** An agent measured something in another process: show it on the lines, and say so once. */
  let telling = false;
  const arrived = async (uri: vscode.Uri) => {
    const record = history.read(path.basename(uri.fsPath));
    if (record?.by !== 'agent') return;
    await index.sync();
    if (!roots().includes(record.root)) return;
    if (record.kind === 'bench') {
      lensesChanged.fire();
      return;
    }
    show(viewOf(record, history.before(record)));
    if (telling) return;
    telling = true;
    const before = history.before(record);
    const heap = heapChanged(before, record) ? `, ${allocsFromTo(before!.heap!, record.heap!)}` : '';
    const choice = await vscode.window.showInformationMessage(
      `An agent profiled ${record.entry}: ${before ? `${duration(before.wallMs * 1e6)} → ` : ''}${duration(record.wallMs * 1e6)}${totalChange(before, record)}${heap}.`, 'Show Lines');
    telling = false;
    if (choice && shown) await listLines(shown);
  };
  fs.mkdirSync(history.folder, { recursive: true });
  const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(history.folder), '*.json.gz'), false, true, true);

  const guard = <A extends unknown[]>(what: string, f: (...args: A) => Promise<void>) => (...args: A) => f(...args).catch((e) => reportError(what, e));

  return vscode.Disposable.from(
    lensesChanged, status, plain, watcher, ...decorations,
    watcher.onDidCreate((uri) => void arrived(uri).catch((e) => reportError('Blood profile', e))),
    vscode.commands.registerCommand('blood.profile', guard('Blood profile', profile)),
    vscode.commands.registerCommand('blood.clearProfile', clear),
    vscode.commands.registerCommand('blood.profileHistory', guard('Blood profile', showHistory)),
    vscode.commands.registerCommand('blood.runBenchmark', guard('Blood benchmark', bench)),
    vscode.commands.registerCommand('blood.benchmarkHistory', guard('Blood benchmark', benchHistory)),
    vscode.window.onDidChangeVisibleTextEditors(paintAll),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (shown && e.contentChanges.length && e.document.languageId === 'blood') paintAll();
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
            const [last, previous] = history.benches(realPath(root), name);
            out.push(new vscode.CodeLens(range, { title: '$(dashboard) Run benchmark', command: 'blood.runBenchmark', arguments: [name, root] }));
            if (last) {
              const compared = previous ? ` (${percentChange(previous.medianNs, last.medianNs)} from the last run)` : '';
              out.push(new vscode.CodeLens(range, {
                title: `${duration(last.medianNs)} per iteration${compared} · ${Number(last.allocs.toFixed(2))} allocations`,
                tooltip: 'Show earlier results', command: 'blood.benchmarkHistory', arguments: [name, root],
              }));
            }
          }
        }
        return out;
      },
    }),
  );
}
