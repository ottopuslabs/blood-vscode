import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';

function expandHome(p: string): string {
  if (p === '~') return os.homedir();
  return /^~[\\/]/.test(p) ? path.join(os.homedir(), p.slice(2)) : p;
}

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) return false;
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function onPath(name: string): string | undefined {
  const extensions = process.platform === 'win32' ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';') : [''];
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const ext of extensions) {
      const candidate = path.join(dir, name + ext);
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

export function configuredBloodPath(): string {
  return (vscode.workspace.getConfiguration('blood').get<string>('languageServer.path') ?? '').trim();
}

/** The `blood` executable: the setting, then `BLOOD_PATH`, `PATH`, and where its installers put it. */
export function findBlood(): string | undefined {
  const configured = configuredBloodPath();
  if (configured) {
    const expanded = expandHome(configured);
    if (isExecutableFile(expanded)) return expanded;
    return /[\\/]/.test(expanded) ? undefined : onPath(expanded);
  }
  const fromEnv = process.env.BLOOD_PATH?.trim();
  if (fromEnv && isExecutableFile(expandHome(fromEnv))) return expandHome(fromEnv);
  const home = os.homedir();
  return onPath('blood') ?? [
    path.join(home, '.blood', 'bin', 'blood'),
    path.join(home, '.blood', 'default', 'blood'),
    path.join(home, '.local', 'bin', 'blood'),
    path.join(home, '.cargo', 'bin', 'blood'),
    path.join(process.env.LOCALAPPDATA ?? home, 'Programs', 'Blood', 'bin', 'blood.exe'),
    '/usr/local/bin/blood',
    '/opt/homebrew/bin/blood',
  ].find(isExecutableFile);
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

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export class BloodError extends Error {}

/** Run `blood` without a shell. Rejects only when it can't start, times out, or is cancelled. */
export function runBlood(args: string[], cwd: string, token?: vscode.CancellationToken, timeoutMs = 10 * 60_000): Promise<RunResult> {
  if (!vscode.workspace.isTrusted) return Promise.reject(new BloodError('Trust this workspace to run Blood in it.'));
  const blood = findBlood();
  if (!blood) return Promise.reject(new BloodError('The `blood` command was not found. Install Blood or set "blood.languageServer.path".'));
  return new Promise((resolve, reject) => {
    if (token?.isCancellationRequested) {
      reject(new vscode.CancellationError());
      return;
    }
    const child = spawn(blood, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: /\.(cmd|bat)$/i.test(blood) });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new BloodError(`\`blood ${args[0]}\` took longer than ${Math.round(timeoutMs / 1000)} seconds.`));
    }, timeoutMs);
    const cancel = token?.onCancellationRequested(() => {
      child.kill();
      reject(new vscode.CancellationError());
    });
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => {
      clearTimeout(timer);
      cancel?.dispose();
      reject(new BloodError(`Could not run ${blood}: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      cancel?.dispose();
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

/** Run a command that prints one JSON document. A non-zero exit still has one, so it isn't an error here. */
export async function runBloodJson<T>(args: string[], cwd: string, token?: vscode.CancellationToken): Promise<T> {
  const result = await runBlood(args, cwd, token);
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    const text = (result.stderr || result.stdout).trim().split('\n').slice(0, 5).join('\n');
    throw new BloodError(text || `\`blood ${args[0]}\` printed nothing (exit code ${result.code}).`);
  }
}

export function reportError(what: string, error: unknown): void {
  if (error instanceof vscode.CancellationError) return;
  void vscode.window.showErrorMessage(`${what}: ${error instanceof Error ? error.message : String(error)}`);
}
