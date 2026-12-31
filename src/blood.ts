/** Finds and runs the `blood` command. Knows nothing about VS Code, so the agent server can use it too. */
import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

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

/** The `blood` executable: the configured one, then `BLOOD_PATH`, `PATH`, and where its installers put it. */
export function locateBlood(configured = ''): string | undefined {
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

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export class BloodError extends Error {}
/** The caller's signal stopped the command. */
export class BloodCancelled extends BloodError {}

/** Run `blood` without a shell. Rejects only when it can't start, times out, or is cancelled. */
export function spawnBlood(blood: string, args: string[], cwd: string, signal?: AbortSignal, timeoutMs = 10 * 60_000): Promise<RunResult> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new BloodCancelled('Cancelled.'));
      return;
    }
    const child = spawn(blood, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: /\.(cmd|bat)$/i.test(blood) });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill();
      reject(new BloodError(`\`blood ${args[0]}\` took longer than ${Math.round(timeoutMs / 1000)} seconds.`));
    }, timeoutMs);
    const cancel = () => {
      child.kill();
      reject(new BloodCancelled('Cancelled.'));
    };
    signal?.addEventListener('abort', cancel, { once: true });
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
    };
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => {
      done();
      reject(new BloodError(`Could not run ${blood}: ${e.message}`));
    });
    child.on('close', (code) => {
      done();
      resolve({ code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

/** A command that prints one JSON document. A non-zero exit still has one, so it isn't an error here. */
export function parseBloodJson<T>(command: string, result: RunResult): T {
  try {
    return JSON.parse(result.stdout) as T;
  } catch {
    const text = (result.stderr || result.stdout).trim().split('\n').slice(0, 5).join('\n');
    throw new BloodError(text || `\`blood ${command}\` printed nothing (exit code ${result.code}).`);
  }
}
