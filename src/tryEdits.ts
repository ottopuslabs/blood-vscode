import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { Edit } from './lang/workspace';
import { LanguageIndex } from './languageIndex';
import { packageRoot, runBloodJson } from './toolchain';

const SKIP = new Set(['.git', 'node_modules', 'dist', 'target']);

/**
 * Whether the package around `uri` still compiles with `edits`. Tried on a temporary copy, with what's typed but not saved.
 * When a rename leaves out a use it should have changed, the old name no longer exists there and the check fails.
 */
export async function compiles(uri: vscode.Uri, index: LanguageIndex, edits: Edit[], token: vscode.CancellationToken): Promise<boolean> {
  const root = packageRoot(uri);
  if (!root || !vscode.workspace.isTrusted) return false;
  const inside = (id: string) => {
    if (!id.startsWith('file:')) return undefined;
    const relative = path.relative(root, vscode.Uri.parse(id).fsPath);
    return relative.startsWith('..') || path.isAbsolute(relative) ? undefined : relative;
  };
  // This check can't speak for code outside the package.
  if (edits.some((e) => inside(e.file.id) === undefined)) return false;
  const temp = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'blood-rename-'));
  try {
    const copy = path.join(temp, path.basename(root));
    await fs.promises.cp(root, copy, { recursive: true, filter: (p) => p === root || !SKIP.has(path.basename(p)) });
    for (const file of index.workspace.files.values()) {
      const relative = inside(file.id);
      if (relative === undefined || file.library) continue;
      let text = file.parsed.source;
      for (const e of edits.filter((x) => x.file === file).sort((a, b) => b.start - a.start)) text = text.slice(0, e.start) + e.text + text.slice(e.end);
      await fs.promises.writeFile(path.join(copy, relative), text);
    }
    return (await runBloodJson<{ ok?: boolean }>(['check', '--json'], copy, token)).ok === true;
  } catch {
    return false;
  } finally {
    await fs.promises.rm(temp, { recursive: true, force: true });
  }
}
