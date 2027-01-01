// Runs inside VS Code's extension host, with the extension loaded for real.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

export interface Result {
  name: string;
  ok: boolean;
  error?: string;
}

const root = process.env.BLOOD_TEST_WORKSPACE!;
const calls = (): { args: string[]; cwd: string }[] => fs.readFileSync(process.env.FAKE_BLOOD_LOG!, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const command = async <T = unknown>(id: string, ...args: unknown[]): Promise<T> => vscode.commands.executeCommand<T>(id, ...args);

async function until<T>(what: string, check: () => T | Promise<T>): Promise<NonNullable<T>> {
  for (let i = 0; i < 100; i++) {
    const got = await check();
    if (got) return got;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const tests: Record<string, (doc: vscode.TextDocument) => Promise<void>> = {
  async 'activates and starts one language server with one --stdio'() {
    await until('activation', () => vscode.extensions.getExtension('ottopuslabs.blood-lens')?.isActive);
    const lsp = await until('the server', () => calls().filter((c) => c.args[0] === 'lsp')[0]);
    assert.deepEqual(lsp.args, ['lsp', '--stdio']);
  },
  async 'shows the server\'s diagnostics and hover'(doc) {
    await until('diagnostics', () => vscode.languages.getDiagnostics(doc.uri).some((d) => d.message === 'from the server'));
    const hovers = await command<vscode.Hover[]>('vscode.executeHoverProvider', doc.uri, new vscode.Position(0, 1));
    assert.equal(hovers.length, 1, 'only the server answers while it runs');
  },
  async 'completes fields, methods and the standard library'(doc) {
    const labels = async (needle: string) => {
      const at = doc.positionAt(doc.getText().indexOf(needle) + needle.length);
      return (await command<vscode.CompletionList>('vscode.executeCompletionItemProvider', doc.uri, at, '.')).items.map((i) => i.label);
    };
    const got = await labels('origin.');
    assert.ok(['x', 'y', 'shift'].every((l) => got.includes(l)), got.join());
    await until('std signatures', async () => (await labels('name.')).includes('trim'));
  },
  async 'finds references across files and renames them'(doc) {
    const at = doc.positionAt(doc.getText().indexOf('Point.shift') + 7);
    const refs = await command<vscode.Location[]>('vscode.executeReferenceProvider', doc.uri, at);
    assert.equal(new Set(refs.map((r) => path.basename(r.uri.fsPath))).size, 2);
    const edit = await command<vscode.WorkspaceEdit>('vscode.executeDocumentRenameProvider', doc.uri, at, 'moved');
    assert.equal(edit.entries().length, 2);
    await assert.rejects(command<vscode.WorkspaceEdit>('vscode.executeDocumentRenameProvider', doc.uri, at, 'match'));
  },
  async 'asks the compiler about a rename it is not sure of'(doc) {
    const at = doc.positionAt(doc.getText().indexOf('y: f32 = 0.0'));
    const edit = await command<vscode.WorkspaceEdit>('vscode.executeDocumentRenameProvider', doc.uri, at, 'height');
    assert.ok(edit.entries().length >= 1);
    await assert.rejects(command<vscode.WorkspaceEdit>('vscode.executeDocumentRenameProvider', doc.uri, at, 'broken_name'), /could mean something else/);
    assert.ok(!doc.isDirty, 'trying the edits leaves the file alone');
  },
  async 'gives signature help, type hints, semantic tokens and callers'(doc) {
    const text = doc.getText();
    const help = await command<vscode.SignatureHelp>('vscode.executeSignatureHelpProvider', doc.uri, doc.positionAt(text.indexOf('shift(1.0') + 6), '(');
    assert.match(help.signatures[0].label, /^Point\.shift\(dx: f32\)/);
    const hints = await command<vscode.InlayHint[]>('vscode.executeInlayHintProvider', doc.uri, new vscode.Range(0, 0, doc.lineCount, 0));
    assert.ok(hints.some((h) => String(h.label).includes('Point')));
    assert.ok((await command<vscode.SemanticTokens>('vscode.provideDocumentSemanticTokens', doc.uri)).data.length > 0);
    const [item] = await command<vscode.CallHierarchyItem[]>('vscode.prepareCallHierarchy', doc.uri, doc.positionAt(text.indexOf('Point.shift') + 7));
    const incoming = await command<vscode.CallHierarchyIncomingCall[]>('vscode.provideIncomingCalls', item);
    assert.deepEqual(incoming.map((c) => c.from.name).sort(), ['main', 'moves']);
  },
  async 'lints, and offers to remove a clone and fill a match'(doc) {
    await command('blood.lintFile');
    const lint = await until('lint', () => vscode.languages.getDiagnostics(doc.uri).find((d) => d.source === 'blood lint'));
    assert.equal(doc.getText(lint.range), 'p.clone()');
    // VS Code answers with nothing when another extension registers its actions during the request, so ask again.
    const action = (title: string, range: vscode.Range) => until(title, async () =>
      (await command<vscode.CodeAction[]>('vscode.executeCodeActionProvider', doc.uri, range)).find((a) => a.title === title));
    await action('Remove the unneeded clone', lint.range);
    const at = doc.positionAt(doc.getText().indexOf('match side') + 1);
    const fill = await action('Add the missing match arms', new vscode.Range(at, at));
    assert.match(fill.edit!.entries()[0][1][0].newText, /\.Right => \$right,/);
  },
  async 'offers run, debug, profile and benchmark, and shows a result'(doc) {
    const titles = async () => (await command<vscode.CodeLens[]>('vscode.executeCodeLensProvider', doc.uri, 50)).map((l) => l.command?.title ?? '');
    const before = await titles();
    assert.ok(before.some((b) => b.endsWith('Run benchmark')), before.join());
    const main = await vscode.workspace.openTextDocument(path.join(root, 'main.blood'));
    const onMain = (await command<vscode.CodeLens[]>('vscode.executeCodeLensProvider', main.uri, 50)).map((l) => l.command?.title.split(' ').pop());
    assert.deepEqual(onMain, ['Run', 'Debug', 'Profile']);
    await command('blood.runBenchmark', 'app.bench_sum', root);
    assert.ok((await titles()).some((t) => t.startsWith('1.64 ns per iteration')));
  },
  async 'profiles, and lists the package\'s own lines first'(doc) {
    const accept = () => command('workbench.action.acceptSelectedQuickOpenItem');
    const profiles = () => calls().filter((c) => c.args[0] === 'profile').length;
    const done = command('blood.profile', 'app.main', root);
    let finished = false;
    void done.then(() => { finished = true; });
    // The first prompt asks for arguments, the second lists the lines.
    await until('the profile', async () => { await accept(); return profiles() === 1; });
    await until('a chosen line', async () => { await accept(); return finished; });
    const editor = vscode.window.activeTextEditor!;
    assert.equal(editor.document.uri.fsPath, doc.uri.fsPath);
    assert.match(doc.lineAt(editor.selection.active.line).text, /p\.clone\(\)/);

    // After an edit, the function that got slower comes first, and the line that moved is still found.
    const main = await vscode.workspace.openTextDocument(path.join(root, 'main.blood'));
    const edit = new vscode.WorkspaceEdit();
    edit.insert(main.uri, new vscode.Position(1, 0), '// edited\n');
    await vscode.workspace.applyEdit(edit);
    await main.save();
    let again = false;
    void command('blood.profile', 'app.main', root).then(() => { again = true; });
    await until('the second profile', async () => { await accept(); return profiles() === 2; });
    await until('a changed function', async () => { await accept(); return again; });
    const second = vscode.window.activeTextEditor!;
    assert.equal(second.document.uri.fsPath, main.uri.fsPath);
    assert.match(main.lineAt(second.selection.active.line).text, /p\.shift/);
    const undo = new vscode.WorkspaceEdit();
    undo.delete(main.uri, new vscode.Range(1, 0, 2, 0));
    await vscode.workspace.applyEdit(undo);
    await main.save();
  },
  async 'keeps the profiles, and picks up one that an agent made'() {
    // Pick the older profile: the latest one is compared with it.
    let done = false;
    void command('blood.profileHistory').then(() => { done = true; });
    await new Promise((r) => setTimeout(r, 1000));
    await command('workbench.action.quickOpenSelectNext');
    await until('a line from the history', async () => { await command('workbench.action.acceptSelectedQuickOpenItem'); return done; });
    assert.equal(path.basename(vscode.window.activeTextEditor!.document.uri.fsPath), 'main.blood');

    const folder = path.join(process.env.BLOOD_TEST_DATA!, 'User', 'globalStorage', 'ottopuslabs.blood-lens', 'history');
    const files = () => fs.readdirSync(folder).filter((f) => f.endsWith('.json.gz'));
    assert.equal(files().filter((f) => f.includes('-you-')).length, 3, 'two profiles and a benchmark');
    const server = spawn(process.execPath, [path.join(vscode.extensions.getExtension('ottopuslabs.blood-lens')!.extensionPath, 'dist', 'mcp.js'), '--history', folder], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' } });
    let said = '';
    server.stdout.on('data', (d) => { said += d; });
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'run_benchmark', arguments: { package: root, name: 'app.bench_sum' } } })}\n`);
    await until('the agent\'s answer', () => said.includes('\n'));
    server.kill();
    assert.match(said, /NO CLEAR CHANGE/, said);
    const math = await vscode.workspace.openTextDocument(path.join(root, 'math.blood'));
    await until('the comparison above the benchmark', async () =>
      (await command<vscode.CodeLens[]>('vscode.executeCodeLensProvider', math.uri, 50)).some((l) => l.command?.title.includes('+0.0% from the last run')));
  },
  async 'adds the agent server to OpenCode'() {
    void command('blood.connectAgent');
    await new Promise((r) => setTimeout(r, 1000));
    await command('workbench.action.quickOpenSelectNext');
    const file = path.join(process.env.OPENCODE_CONFIG_DIR!, 'opencode.json');
    await until('the OpenCode settings', async () => { await command('workbench.action.acceptSelectedQuickOpenItem'); return fs.existsSync(file); });
    const entry = JSON.parse(fs.readFileSync(file, 'utf8')).mcp['blood-lens'];
    assert.equal(entry.environment.ELECTRON_RUN_AS_NODE, '1');
    assert.ok(fs.existsSync(entry.command[1]), entry.command[1]);
  },
  async 'runs tests and reports the failure'() {
    await command('testing.refreshTests');
    await command('testing.runAll');
    const call = await until('a test run', () => calls().find((c) => c.args[0] === 'test'));
    assert.deepEqual(call.args, ['test', '--json', 'app.moves', 'app.it fails']);
  },
  async 'lists tasks for the package'() {
    const names = (await vscode.tasks.fetchTasks({ type: 'blood' })).map((t) => t.name).sort();
    assert.deepEqual(names, ['build', 'check', 'lint', 'run', 'test']);
  },
  async 'shows generated code'(doc) {
    const editor = await vscode.window.showTextDocument(doc);
    const at = doc.positionAt(doc.getText().indexOf('struct Point'));
    editor.selection = new vscode.Selection(at, at);
    await command('blood.showGenerated');
    assert.match(vscode.window.activeTextEditor!.document.getText(), /impl std\.Json for Point/);
  },
  async 'completes manifest fields'() {
    const manifest = await vscode.workspace.openTextDocument(path.join(root, 'package.blood'));
    const at = manifest.positionAt(manifest.getText().lastIndexOf('}'));
    const items = (await command<vscode.CompletionList>('vscode.executeCompletionItemProvider', manifest.uri, at)).items.map((i) => i.label);
    assert.ok(items.includes('deps') && !items.includes('name'), items.slice(0, 20).join());
  },
  async 'still answers when the server is off'(doc) {
    await vscode.workspace.getConfiguration('blood').update('languageServer.enabled', false, vscode.ConfigurationTarget.Global);
    const at = doc.positionAt(doc.getText().indexOf('origin.shift') + 8);
    await until('the fallback definition', async () => {
      const found = await command<vscode.Location[]>('vscode.executeDefinitionProvider', doc.uri, at);
      return found.length === 1 && doc.getText(found[0].range) === 'shift';
    });
  },
};

export async function run(): Promise<void> {
  const doc = await vscode.workspace.openTextDocument(path.join(root, 'math.blood'));
  await vscode.window.showTextDocument(doc);
  const results: Result[] = [];
  for (const [name, test] of Object.entries(tests)) {
    try {
      await test(doc);
      results.push({ name, ok: true });
    } catch (error) {
      results.push({ name, ok: false, error: error instanceof Error ? error.stack ?? String(error) : String(error) });
    }
  }
  fs.writeFileSync(process.env.BLOOD_TEST_RESULTS!, JSON.stringify(results));
}
