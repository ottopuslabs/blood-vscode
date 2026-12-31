import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { qualified } from './lang/workspace';
import { LanguageIndex } from './languageIndex';
import { findBlood, packageRoot, reportError, runBlood, runBloodJson } from './toolchain';

interface BloodTask extends vscode.TaskDefinition {
  command: string;
  args?: string[];
  /** The package folder, relative to the workspace folder. */
  package?: string;
}

const COMMANDS: [string, vscode.TaskGroup | undefined][] = [
  ['check', vscode.TaskGroup.Build], ['build', vscode.TaskGroup.Build], ['test', vscode.TaskGroup.Test], ['lint', undefined], ['run', undefined],
];

function toTask(definition: BloodTask, scope: vscode.WorkspaceFolder | vscode.TaskScope, cwd: string): vscode.Task {
  const label = [definition.command, ...definition.args ?? []].join(' ') + (definition.package ? ` (${definition.package})` : '');
  const execution = new vscode.ProcessExecution(findBlood() ?? 'blood', [definition.command, ...definition.args ?? []], { cwd });
  return new vscode.Task(definition, scope, label, 'blood', execution, definition.command === 'run' ? [] : '$blood');
}

export function registerTasks(index: LanguageIndex): vscode.Disposable {
  const mainOf = (root: string): string | undefined => {
    for (const f of index.workspace.files.values()) {
      if (f.library || !f.id.startsWith('file:') || packageRoot(vscode.Uri.parse(f.id)) !== root) continue;
      const main = f.parsed.decls.find((d) => d.kind === 'fn' && d.name === 'main');
      if (main) return qualified(main);
    }
    return undefined;
  };
  const currentRoot = (): string | undefined => {
    const active = vscode.window.activeTextEditor?.document.uri;
    const root = active && packageRoot(active);
    if (root) return root;
    return vscode.workspace.workspaceFolders?.map((f) => f.uri.fsPath).find((p) => fs.existsSync(path.join(p, 'package.blood')));
  };

  /** Build with symbols, and hand the program to whichever LLDB extension is installed. */
  const resolveDebug = async (config: vscode.DebugConfiguration, folder: vscode.WorkspaceFolder | undefined, token?: vscode.CancellationToken) => {
    await index.sync();
    const root = config.cwd ?? currentRoot() ?? folder?.uri.fsPath;
    const entry = config.entry ?? (root && mainOf(root));
    if (!root || !entry) throw new Error('Open a Blood package with a `main` function, or set "entry" in launch.json.');
    const lldb = ['vadimcn.vscode-lldb', 'llvm-vs-code-extensions.lldb-dap'].find((id) => vscode.extensions.getExtension(id));
    if (!lldb) {
      const pick = await vscode.window.showErrorMessage('Debugging Blood needs the CodeLLDB extension.', 'Show CodeLLDB');
      if (pick) await vscode.commands.executeCommand('workbench.extensions.search', 'vadimcn.vscode-lldb');
      return undefined;
    }
    await vscode.workspace.saveAll(false);
    const out = path.join(await fs.promises.mkdtemp(path.join(os.tmpdir(), 'blood-debug-')), process.platform === 'win32' ? 'program.exe' : 'program');
    const built = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: `Building ${entry}`, cancellable: true },
      (_, cancel) => runBlood(['build', entry, '--dev', '--symbols', '-o', out], root, token ?? cancel));
    if (built.code !== 0) throw new Error((built.stderr || built.stdout).trim().split('\n').slice(0, 8).join('\n') || 'The build failed.');
    return {
      type: lldb.startsWith('vadimcn') ? 'lldb' : 'lldb-dap', request: 'launch', name: config.name || `Debug ${entry}`,
      program: out, args: config.args ?? [], cwd: root, env: config.env,
    };
  };

  return vscode.Disposable.from(
    vscode.tasks.registerTaskProvider('blood', {
      async provideTasks() {
        await index.ready;
        const roots = new Set<string>();
        for (const id of index.workspace.files.keys()) if (/\/package\.blood$/.test(id) && !id.includes('/.blood/')) roots.add(path.dirname(vscode.Uri.parse(id).fsPath));
        const out: vscode.Task[] = [];
        for (const root of roots) {
          const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
          if (!folder) continue;
          const inside = path.relative(folder.uri.fsPath, root);
          for (const [command, group] of COMMANDS) {
            if (command === 'run' && !mainOf(root)) continue;
            const task = toTask({ type: 'blood', command, ...(inside ? { package: inside } : {}) }, folder, root);
            task.group = group;
            out.push(task);
          }
        }
        return out;
      },
      resolveTask(task) {
        const definition = task.definition as BloodTask;
        const folder = typeof task.scope === 'object' ? task.scope : vscode.workspace.workspaceFolders?.[0];
        if (!folder || !definition.command) return undefined;
        return toTask(definition, folder, path.join(folder.uri.fsPath, definition.package ?? ''));
      },
    }),

    vscode.debug.registerDebugConfigurationProvider('blood', {
      provideDebugConfigurations: () => [{ type: 'blood', request: 'launch', name: 'Debug Blood program' }],
      async resolveDebugConfiguration(folder, config, token) {
        try {
          return await resolveDebug(config, folder, token);
        } catch (error) {
          reportError('Blood debug', error);
          return undefined;
        }
      },
    }),

    vscode.commands.registerCommand('blood.run', async (entry?: string, root = currentRoot()) => {
      if (!root) {
        void vscode.window.showWarningMessage('Open a file in a Blood package first.');
        return;
      }
      await vscode.workspace.saveAll(false);
      const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root)) ?? vscode.TaskScope.Workspace;
      await vscode.tasks.executeTask(toTask({ type: 'blood', command: 'run', args: entry ? [entry] : [] }, folder, root));
    }),
    vscode.commands.registerCommand('blood.debug', (entry?: string, root?: string) =>
      vscode.debug.startDebugging(root ? vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root)) : undefined,
        { type: 'blood', request: 'launch', name: entry ? `Debug ${entry}` : 'Debug Blood program', entry, cwd: root })),

    vscode.commands.registerCommand('blood.showGenerated', async () => {
      const editor = vscode.window.activeTextEditor;
      const root = editor && packageRoot(editor.document.uri);
      if (!editor || !root) return;
      try {
        const file = index.file(editor.document);
        const at = editor.document.offsetAt(editor.selection.active);
        const decl = file.parsed.decls.find((d) => d.start <= at && at <= d.end && (d.kind === 'struct' || d.kind === 'enum'));
        if (!decl) {
          void vscode.window.showWarningMessage('Put the cursor in a struct or enum that has `@derive`.');
          return;
        }
        const report = await runBloodJson<{ items?: { name: string; source: string }[]; message?: string }>(['show', '--expanded', '--json', qualified(decl)], root);
        if (!report.items) throw new Error(report.message ?? 'Blood did not return the generated code.');
        if (!report.items.length) {
          void vscode.window.showInformationMessage(`\`${decl.name}\` has no generated code to show.`);
          return;
        }
        const document = await vscode.workspace.openTextDocument({ language: 'blood', content: report.items.map((i) => i.source.trim()).join('\n\n') + '\n' });
        await vscode.window.showTextDocument(document, { preview: true, viewColumn: vscode.ViewColumn.Beside });
      } catch (error) {
        reportError('Blood', error);
      }
    }),
  );
}
