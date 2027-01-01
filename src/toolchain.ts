import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { BloodCancelled, BloodError, RunResult, locateBlood, parseBloodJson, spawnBlood } from './blood';

export function configuredBloodPath(): string {
  return (vscode.workspace.getConfiguration('blood').get<string>('languageServer.path') ?? '').trim();
}

export function findBlood(): string | undefined {
  return locateBlood(configuredBloodPath());
}

/** The closest folder at or above `file` with a `package.blood`, inside the workspace. */
export function packageRoot(file: vscode.Uri): string | undefined {
  if (file.scheme !== 'file') return undefined;
  const top = vscode.workspace.getWorkspaceFolder(file)?.uri.fsPath;
  for (let dir = path.dirname(file.fsPath); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'package.blood')) || fs.existsSync(path.join(dir, 'workspace.blood'))) return dir;
    if (dir === top || dir === path.dirname(dir)) return undefined;
  }
}

/** Run `blood` in a trusted workspace. Rejects only when it can't start, times out, or is cancelled. */
export async function runBlood(args: string[], cwd: string, token?: vscode.CancellationToken, timeoutMs?: number): Promise<RunResult> {
  if (!vscode.workspace.isTrusted) throw new BloodError('Trust this workspace to run Blood in it.');
  const blood = findBlood();
  if (!blood) throw new BloodError('The `blood` command was not found. Install Blood or set "blood.languageServer.path".');
  const abort = new AbortController();
  if (token?.isCancellationRequested) abort.abort();
  const listener = token?.onCancellationRequested(() => abort.abort());
  try {
    return await spawnBlood(blood, args, cwd, abort.signal, timeoutMs);
  } catch (error) {
    throw error instanceof BloodCancelled ? new vscode.CancellationError() : error;
  } finally {
    listener?.dispose();
  }
}

export async function runBloodJson<T>(args: string[], cwd: string, token?: vscode.CancellationToken): Promise<T> {
  return parseBloodJson<T>(args[0], await runBlood(args, cwd, token));
}

export function reportError(what: string, error: unknown): void {
  if (error instanceof vscode.CancellationError) return;
  void vscode.window.showErrorMessage(`${what}: ${error instanceof Error ? error.message : String(error)}`);
}
