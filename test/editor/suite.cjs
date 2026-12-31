// Runs inside VS Code's extension host, with the extension loaded for real.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vscode = require('vscode');

const root = process.env.BLOOD_TEST_WORKSPACE;
const calls = () => fs.readFileSync(process.env.FAKE_BLOOD_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
const run = (command, ...args) => vscode.commands.executeCommand(command, ...args);

async function until(what, check) {
  for (let i = 0; i < 100; i++) {
    const got = await check();
    if (got) return got;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const tests = {
  async 'activates and starts one language server with one --stdio'() {
    await until('activation', () => vscode.extensions.getExtension('bgraokmush.blood-tools')?.isActive);
    const lsp = await until('the server', () => calls().filter((c) => c.args[0] === 'lsp')[0]);
    assert.deepEqual(lsp.args, ['lsp', '--stdio']);
  },
  async 'shows the server\'s diagnostics and hover'(doc) {
    await until('diagnostics', () => vscode.languages.getDiagnostics(doc.uri).some((d) => d.message === 'from the server'));
    const hovers = await run('vscode.executeHoverProvider', doc.uri, new vscode.Position(0, 1));
    assert.equal(hovers.length, 1, 'only the server answers while it runs');
  },
  async 'completes fields, methods and the standard library'(doc) {
    const labels = async (needle) => {
      const at = doc.positionAt(doc.getText().indexOf(needle) + needle.length);
      return (await run('vscode.executeCompletionItemProvider', doc.uri, at, '.')).items.map((i) => i.label);
    };
    const got = await labels('origin.');
    assert.ok(['x', 'y', 'shift'].every((l) => got.includes(l)), got.join());
    await until('std signatures', async () => (await labels('name.')).includes('trim'));
  },
  async 'finds references across files and renames them'(doc) {
    const at = doc.positionAt(doc.getText().indexOf('Point.shift') + 7);
    const refs = await run('vscode.executeReferenceProvider', doc.uri, at);
    assert.equal(new Set(refs.map((r) => path.basename(r.uri.fsPath))).size, 2);
    const edit = await run('vscode.executeDocumentRenameProvider', doc.uri, at, 'moved');
    assert.equal(edit.entries().length, 2);
    await assert.rejects(run('vscode.executeDocumentRenameProvider', doc.uri, at, 'match'));
  },
  async 'asks the compiler about a rename it is not sure of'(doc) {
    const at = doc.positionAt(doc.getText().indexOf('y: f32 = 0.0'));
    const edit = await run('vscode.executeDocumentRenameProvider', doc.uri, at, 'height');
    assert.ok(edit.entries().length >= 1);
    await assert.rejects(run('vscode.executeDocumentRenameProvider', doc.uri, at, 'broken_name'), /could mean something else/);
    assert.ok(!doc.isDirty, 'trying the edits leaves the file alone');
  },
  async 'gives signature help, type hints, semantic tokens and callers'(doc) {
    const text = doc.getText();
    const help = await run('vscode.executeSignatureHelpProvider', doc.uri, doc.positionAt(text.indexOf('shift(1.0') + 6), '(');
    assert.match(help.signatures[0].label, /^Point\.shift\(dx: f32\)/);
    const hints = await run('vscode.executeInlayHintProvider', doc.uri, new vscode.Range(0, 0, doc.lineCount, 0));
    assert.ok(hints.some((h) => String(h.label).includes('Point')));
    assert.ok((await run('vscode.provideDocumentSemanticTokens', doc.uri)).data.length > 0);
    const [item] = await run('vscode.prepareCallHierarchy', doc.uri, doc.positionAt(text.indexOf('Point.shift') + 7));
    const incoming = await run('vscode.provideIncomingCalls', item);
    assert.deepEqual(incoming.map((c) => c.from.name).sort(), ['main', 'moves']);
  },
  async 'lints, and offers to remove a clone and fill a match'(doc) {
    await run('blood.lintFile');
    const lint = await until('lint', () => vscode.languages.getDiagnostics(doc.uri).find((d) => d.source === 'blood lint'));
    assert.equal(doc.getText(lint.range), 'p.clone()');
    const titles = (await run('vscode.executeCodeActionProvider', doc.uri, lint.range)).map((a) => a.title);
    assert.ok(titles.includes('Remove the unneeded clone'), titles.join());
    const at = doc.positionAt(doc.getText().indexOf('match side') + 1);
    const actions = await run('vscode.executeCodeActionProvider', doc.uri, new vscode.Range(at, at));
    const fill = actions.find((a) => a.title === 'Add the missing match arms');
    assert.match(fill.edit.entries()[0][1][0].newText, /\.Right => \$right,/);
  },
  async 'offers run, debug, profile and benchmark, and shows a result'(doc) {
    const titles = async () => (await run('vscode.executeCodeLensProvider', doc.uri, 50)).map((l) => l.command?.title ?? '');
    const before = await titles();
    assert.ok(before.some((b) => b.endsWith('Run benchmark')), before.join());
    const main = await vscode.workspace.openTextDocument(path.join(root, 'main.blood'));
    const onMain = (await run('vscode.executeCodeLensProvider', main.uri, 50)).map((l) => l.command?.title.split(' ').pop());
    assert.deepEqual(onMain, ['Run', 'Debug', 'Profile']);
    await run('blood.runBenchmark', 'app.bench_sum', root);
    assert.ok((await titles()).some((t) => t.startsWith('1.64 ns per iteration')));
  },
  async 'runs tests and reports the failure'() {
    await run('testing.refreshTests');
    await run('testing.runAll');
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
    await run('blood.showGenerated');
    assert.match(vscode.window.activeTextEditor.document.getText(), /impl std\.Json for Point/);
  },
  async 'completes manifest fields'() {
    const manifest = await vscode.workspace.openTextDocument(path.join(root, 'package.blood'));
    const at = manifest.positionAt(manifest.getText().lastIndexOf('}'));
    const items = (await run('vscode.executeCompletionItemProvider', manifest.uri, at)).items.map((i) => i.label);
    assert.ok(items.includes('deps') && !items.includes('name'), items.slice(0, 20).join());
  },
  async 'still answers when the server is off'(doc) {
    await vscode.workspace.getConfiguration('blood').update('languageServer.enabled', false, vscode.ConfigurationTarget.Global);
    const at = doc.positionAt(doc.getText().indexOf('origin.shift') + 8);
    await until('the fallback definition', async () => {
      const found = await run('vscode.executeDefinitionProvider', doc.uri, at);
      return found.length === 1 && doc.getText(found[0].range) === 'shift';
    });
  },
};

exports.run = async () => {
  const doc = await vscode.workspace.openTextDocument(path.join(root, 'math.blood'));
  await vscode.window.showTextDocument(doc);
  const results = [];
  for (const [name, test] of Object.entries(tests)) {
    try {
      await test(doc);
      results.push({ name, ok: true });
    } catch (error) {
      results.push({ name, ok: false, error: String(error.stack ?? error) });
    }
  }
  fs.writeFileSync(process.env.BLOOD_TEST_RESULTS, JSON.stringify(results));
};
