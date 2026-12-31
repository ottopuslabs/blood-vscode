import * as path from 'node:path';
import * as vscode from 'vscode';
import { LanguageIndex } from './languageIndex';
import { Edit } from './lang/workspace';
import { Positions, SELECTOR } from './providers';
import { packageRoot, reportError, runBloodJson } from './toolchain';

interface Finding {
  rule: string;
  severity: string;
  message: string;
  suggestion?: string | null;
  span?: { file: string; byte_lo: number; byte_hi: number; snippet: string } | null;
}

export function registerLint(index: LanguageIndex): vscode.Disposable {
  const diagnostics = vscode.languages.createDiagnosticCollection('blood-lint');
  const running = new Map<string, vscode.CancellationTokenSource>();
  const positions = new Positions();

  const lint = async (document: vscode.TextDocument, asked: boolean) => {
    const root = packageRoot(document.uri);
    if (!root) {
      if (asked) void vscode.window.showWarningMessage('This file is not in a Blood package.');
      return;
    }
    const key = document.uri.toString();
    running.get(key)?.cancel();
    const source = new vscode.CancellationTokenSource();
    running.set(key, source);
    const file = path.relative(root, document.uri.fsPath).split(path.sep).join('/');
    const version = document.version;
    try {
      const report = await runBloodJson<{ findings?: Finding[]; message?: string }>(['lint', '--json', `./${file}`], root, source.token);
      if (!report.findings) throw new Error(report.message ?? 'Blood did not return lint findings. Fix the errors in this package first.');
      if (document.version !== version || document.isClosed) return;
      const bytes = Buffer.from(document.getText());
      const list: vscode.Diagnostic[] = [];
      for (const f of report.findings) {
        if (!f.span || path.normalize(f.span.file) !== path.normalize(file)) continue;
        const start = bytes.subarray(0, f.span.byte_lo).toString().length;
        const end = start + bytes.subarray(f.span.byte_lo, f.span.byte_hi).toString().length;
        const d = new vscode.Diagnostic(new vscode.Range(document.positionAt(start), document.positionAt(end)),
          f.suggestion ? `${f.message}\n${f.suggestion}` : f.message,
          f.severity === 'error' ? vscode.DiagnosticSeverity.Error : f.severity === 'warning' ? vscode.DiagnosticSeverity.Warning : vscode.DiagnosticSeverity.Information);
        d.source = 'blood lint';
        d.code = f.rule;
        list.push(d);
      }
      diagnostics.set(document.uri, list);
      if (asked) void vscode.window.setStatusBarMessage(list.length ? `Blood lint: ${list.length} finding${list.length === 1 ? '' : 's'}` : 'Blood lint: nothing to report', 4000);
    } catch (error) {
      if (asked) reportError('Blood lint', error);
    } finally {
      if (running.get(key) === source) running.delete(key);
      source.dispose();
    }
  };

  const toAction = (title: string, edit: Edit | undefined, kind: vscode.CodeActionKind): vscode.CodeAction[] => {
    if (!edit) return [];
    const action = new vscode.CodeAction(title, kind);
    action.edit = new vscode.WorkspaceEdit();
    action.edit.replace(vscode.Uri.parse(edit.file.id), positions.range(edit.file, edit.start, edit.end), edit.text);
    return [action];
  };

  return vscode.Disposable.from(
    diagnostics,
    vscode.commands.registerCommand('blood.lintFile', async () => {
      const document = vscode.window.activeTextEditor?.document;
      if (document?.languageId !== 'blood') return;
      if (document.isDirty) await document.save();
      await lint(document, true);
    }),
    vscode.workspace.onDidSaveTextDocument((d) => {
      if (d.languageId === 'blood' && vscode.workspace.getConfiguration('blood', d.uri).get<boolean>('lint.onSave')) void lint(d, false);
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (e.contentChanges.length && diagnostics.has(e.document.uri)) diagnostics.delete(e.document.uri);
    }),
    vscode.workspace.onDidCloseTextDocument((d) => diagnostics.delete(d.uri)),
    vscode.languages.registerCodeActionsProvider(SELECTOR, {
      async provideCodeActions(document, range, context) {
        await index.ready;
        const file = index.file(document);
        const at = document.offsetAt(range.start);
        const out = [
          ...toAction('Add the missing match arms', index.workspace.fillMatch(file, at), vscode.CodeActionKind.QuickFix),
          ...toAction('Add the missing fields', index.workspace.fillFields(file, at), vscode.CodeActionKind.QuickFix),
        ];
        for (const d of context.diagnostics) {
          const text = document.getText(d.range);
          if (d.source !== 'blood lint' || d.code !== 'needless_clone' || !/^[\w.[\]]+\.clone\(\)$/.test(text)) continue;
          const [action] = toAction('Remove the unneeded clone', {
            file, start: document.offsetAt(d.range.end) - '.clone()'.length, end: document.offsetAt(d.range.end), text: '',
          }, vscode.CodeActionKind.QuickFix);
          action.diagnostics = [d];
          action.isPreferred = true;
          out.push(action);
        }
        return out;
      },
    }, { providedCodeActionKinds: [vscode.CodeActionKind.QuickFix] }),
  );
}
