import * as path from 'node:path';
import * as vscode from 'vscode';
import { LanguageIndex, isRealFile } from './languageIndex';
import { Positions } from './providers';
import { packageRoot, reportError, runBloodJson } from './toolchain';

interface Choice {
  name: string;
  refusal?: string;
  cached?: boolean;
  observation?: { stop: string; detail?: string; stdout?: string; stderr?: string; rerun?: string } | null;
}

interface Report {
  ok?: boolean;
  message?: string;
  error?: string;
  choices?: Choice[];
  refusals?: { name: string; why: string }[];
  exclusions?: { name: string; why: string }[];
  diagnostics?: string[];
}

interface Case {
  root: string;
  name: string;
}

/** `blood` takes test names as arguments, so a very long list is split. */
const BATCH = 200;

export function registerTesting(index: LanguageIndex): vscode.Disposable {
  const controller = vscode.tests.createTestController('blood', 'Blood');
  const cases = new Map<string, Case>();
  const positions = new Positions();

  // The index already knows every test and its line, so the list is ready at once and works before the code compiles.
  const refresh = () => {
    cases.clear();
    const packages = new Map<string, vscode.TestItem>();
    for (const file of index.workspace.files.values()) {
      if (file.library || !isRealFile(file) || !file.id.startsWith('file:')) continue;
      const found = file.parsed.decls.filter((d) => d.kind === 'test' || d.kind === 'prop');
      if (!found.length) continue;
      const uri = vscode.Uri.parse(file.id);
      const root = packageRoot(uri);
      if (!root) continue;
      let parent = packages.get(root);
      if (!parent) {
        parent = controller.createTestItem(root, path.basename(root), vscode.Uri.file(root));
        packages.set(root, parent);
      }
      const item = controller.createTestItem(file.id, path.relative(root, uri.fsPath), uri);
      parent.children.add(item);
      for (const d of found) {
        const name = d.namespace ? `${d.namespace}.${d.name}` : d.name;
        const test = controller.createTestItem(`${file.id}#${name}`, d.name, uri);
        test.range = positions.range(file, d.start, d.end);
        item.children.add(test);
        cases.set(test.id, { root, name });
      }
    }
    controller.items.replace([...packages.values()]);
  };
  let timer: NodeJS.Timeout | undefined;
  const refreshSoon = () => {
    clearTimeout(timer);
    timer = setTimeout(refresh, 400);
  };
  controller.refreshHandler = async () => {
    await index.sync();
    refresh();
  };

  const selected = (request: vscode.TestRunRequest): vscode.TestItem[] => {
    const out: vscode.TestItem[] = [];
    const visit = (item: vscode.TestItem) => {
      if (request.exclude?.includes(item)) return;
      if (cases.has(item.id)) out.push(item);
      item.children.forEach(visit);
    };
    if (request.include) request.include.forEach(visit);
    else controller.items.forEach(visit);
    return out;
  };

  const run = async (request: vscode.TestRunRequest, token: vscode.CancellationToken, extra: string[]) => {
    await vscode.workspace.saveAll(false);
    const byRoot = new Map<string, vscode.TestItem[]>();
    for (const item of selected(request)) {
      const { root } = cases.get(item.id)!;
      byRoot.set(root, [...byRoot.get(root) ?? [], item]);
    }
    const testRun = controller.createTestRun(request);
    const print = (text: string, item?: vscode.TestItem) => testRun.appendOutput(text.replace(/\r?\n/g, '\r\n') + '\r\n', undefined, item);
    try {
      for (const [root, items] of byRoot) {
        for (let from = 0; from < items.length && !token.isCancellationRequested; from += BATCH) {
          const batch = items.slice(from, from + BATCH);
          for (const item of batch) testRun.started(item);
          const args = ['test', ...extra, '--json', ...batch.map((item) => cases.get(item.id)!.name)];
          let report: Report;
          try {
            report = await runBloodJson<Report>(args, root, token);
          } catch (error) {
            for (const item of batch) {
              if (error instanceof vscode.CancellationError) testRun.skipped(item);
              else testRun.errored(item, new vscode.TestMessage(String(error instanceof Error ? error.message : error)));
            }
            continue;
          }
          settle(report, batch, testRun, print, root);
        }
      }
    } finally {
      testRun.end();
    }
  };

  const settle = (report: Report, batch: vscode.TestItem[], testRun: vscode.TestRun, print: (t: string, i?: vscode.TestItem) => void, root: string) => {
    const choices = new Map((report.choices ?? []).map((c) => [c.name, c]));
    const why = new Map([...report.refusals ?? [], ...report.exclusions ?? []].map((r) => [r.name, r.why]));
    const general = report.diagnostics?.join('\n\n') || report.message || report.error;
    if (general) print(general);
    for (const item of batch) {
      const { name } = cases.get(item.id) ?? { name: '' };
      const choice = choices.get(name);
      const seen = choice?.observation;
      for (const text of [seen?.stdout, seen?.stderr]) if (text) print(text, item);
      if (seen?.stop === 'Complete') {
        testRun.passed(item);
        continue;
      }
      const refused = why.get(name);
      if (!seen && refused && /not a seeded test/.test(refused)) {
        print('Skipped: only a test that takes a seed can be fuzzed.', item);
        testRun.skipped(item);
        continue;
      }
      const reason = seen?.detail || choice?.refusal || why.get(name) || general || seen?.stop || 'Blood did not report a result for this test.';
      const message = new vscode.TestMessage(reason.trim());
      const at = /\(([^()\n]+?\.blood):(\d+)\)/.exec(reason) ?? / at ([^\s:]+\.blood):(\d+)/.exec(reason);
      if (at) message.location = new vscode.Location(vscode.Uri.file(path.resolve(root, at[1])), new vscode.Position(Math.max(0, Number(at[2]) - 1), 0));
      else if (item.uri && item.range) message.location = new vscode.Location(item.uri, item.range);
      if (seen) testRun.failed(item, message);
      else testRun.errored(item, message);
      if (seen?.rerun) print(`Run it again: ${seen.rerun}`, item);
    }
  };

  const profile = (label: string, extra: () => Promise<string[] | undefined> | string[], isDefault = false) => {
    const p = controller.createRunProfile(label, vscode.TestRunProfileKind.Run, async (request, token) => {
      const args = await extra();
      if (!args) return;
      if (!request.continuous) {
        await run(request, token, args);
        return;
      }
      // Blood keeps results for tests whose code didn't change, so running the same set again only costs what a save touched.
      let running = Promise.resolve();
      const again = vscode.workspace.onDidSaveTextDocument((d) => {
        if (d.languageId === 'blood') running = running.then(() => token.isCancellationRequested ? undefined : run(request, token, args)).catch((e) => reportError('Blood tests', e));
      });
      token.onCancellationRequested(() => again.dispose());
    }, isDefault);
    p.supportsContinuousRun = true;
    return p;
  };

  profile('Run', () => [], true);
  profile('Run optimized', () => ['--release']);
  profile('Run with AddressSanitizer', () => ['--asan']);
  profile('Fuzz', async () => {
    const value = await vscode.window.showInputBox({
      title: 'Fuzz Blood tests', prompt: 'How long per test (such as 10s), or how many inputs', value: '10s',
      validateInput: (v) => /^\d+s?$/.test(v.trim()) ? undefined : 'Enter a number, or a number of seconds such as 10s.',
    });
    return value ? [`--fuzz=${value.trim()}`] : undefined;
  });

  void index.ready.then(refresh);
  return vscode.Disposable.from(controller, index.onDidChange(refreshSoon), new vscode.Disposable(() => clearTimeout(timer)));
}
