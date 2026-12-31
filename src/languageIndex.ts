import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { BloodWorkspace, SourceFile } from './lang/workspace';
import { MANIFEST_SCHEMA } from './manifestSchema';
import { findBlood, runBlood, runBloodJson } from './toolchain';

const MAX_FILES = 20_000;
const GENERATED = 'blood-library:';

/** Keeps the parsed workspace in step with what's on disk and in open editors. */
export class LanguageIndex implements vscode.Disposable {
  readonly workspace = new BloodWorkspace();
  readonly ready: Promise<void>;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changed.event;

  constructor(private readonly storage: vscode.Uri, private readonly log: vscode.LogOutputChannel) {
    this.workspace.set(`${GENERATED}manifest`, MANIFEST_SCHEMA, true);
    const watcher = vscode.workspace.createFileSystemWatcher('**/*.blood');
    this.disposables.push(
      this.changed, watcher,
      watcher.onDidCreate((uri) => this.load(uri)),
      watcher.onDidChange((uri) => this.load(uri)),
      watcher.onDidDelete((uri) => {
        this.workspace.delete(uri.toString());
        this.changed.fire();
      }),
      vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.languageId === 'blood' && e.contentChanges.length) this.changed.fire();
      }),
      vscode.workspace.onDidCloseTextDocument((d) => {
        if (d.languageId === 'blood') void this.load(d.uri);
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => void this.scan()),
    );
    this.ready = this.scan();
    void this.ready.then(() => this.loadStandardLibrary());
  }

  /** The parsed form of an open document, as it is right now. */
  file(document: vscode.TextDocument): SourceFile {
    return this.workspace.set(document.uri.toString(), document.getText(), isLibraryPath(document.uri.path) || document.uri.scheme === 'blood-generated');
  }

  /** Bring every open document up to date before a search that crosses files. */
  async sync(): Promise<void> {
    await this.ready;
    for (const d of vscode.workspace.textDocuments) if (d.languageId === 'blood' && d.uri.scheme === 'file') this.file(d);
  }

  private async load(uri: vscode.Uri): Promise<void> {
    if (skipped(uri.path)) return;
    const open = vscode.workspace.textDocuments.find((d) => !d.isClosed && d.uri.toString() === uri.toString());
    try {
      const text = open ? open.getText() : await fs.promises.readFile(uri.fsPath, 'utf8');
      this.workspace.set(uri.toString(), text, isLibraryPath(uri.path));
    } catch {
      this.workspace.delete(uri.toString());
    }
    this.changed.fire();
  }

  private async scan(): Promise<void> {
    const started = Date.now();
    const found = (await vscode.workspace.findFiles('**/*.blood', '**/{node_modules,target,.git}/**', MAX_FILES)).filter((u) => u.scheme === 'file' && !skipped(u.path));
    const seen = new Set(found.map((u) => u.toString()));
    for (const id of [...this.workspace.files.keys()]) if (id.startsWith('file:') && !seen.has(id)) this.workspace.delete(id);
    for (let i = 0; i < found.length; i += 32) {
      await Promise.all(found.slice(i, i + 32).map(async (uri) => {
        try {
          this.workspace.set(uri.toString(), await fs.promises.readFile(uri.fsPath, 'utf8'), isLibraryPath(uri.path));
        } catch {
          // Deleted since the search.
        }
      }));
      // Let the editor breathe between batches.
      await new Promise((resolve) => setImmediate(resolve));
    }
    this.log.info(`Indexed ${found.length} Blood files in ${Date.now() - started} ms.`);
    this.changed.fire();
  }

  /** Ask the compiler for the standard library's signatures once per version, and keep them. */
  private async loadStandardLibrary(): Promise<void> {
    const folder = [...this.workspace.files.keys()].find((id) => /\/(package|workspace)\.blood$/.test(id));
    if (!folder || !vscode.workspace.isTrusted || !findBlood()) return;
    const cwd = path.dirname(vscode.Uri.parse(folder).fsPath);
    try {
      const version = (await runBlood(['--version'], cwd, undefined, 20_000)).stdout.trim();
      const cached = path.join(this.storage.fsPath, `std-${crypto.createHash('sha256').update(version).digest('hex').slice(0, 16)}.blood`);
      let source = await fs.promises.readFile(cached, 'utf8').catch(() => '');
      if (!source) {
        const listing = await runBloodJson<{ name: string; kind: string; sig?: string; doc?: string }[] | { message?: string }>(
          ['map', '--all', '--json', 'std.*'], cwd);
        if (!Array.isArray(listing)) throw new Error('message' in listing && listing.message ? listing.message : 'Blood did not list the standard library.');
        source = listing.filter((d) => d.sig && d.kind !== 'test' && d.kind !== 'impl' && !/^priv\b/.test(d.sig))
          .map((d) => (d.doc ? d.doc.split('\n').map((l) => `/// ${l}\n`).join('') : '') + d.sig!.replace(/\s*\n\s*/g, ' ')).join('\n');
        if (source) {
          await fs.promises.mkdir(this.storage.fsPath, { recursive: true });
          await fs.promises.writeFile(cached, source);
        }
      }
      this.workspace.set(`${GENERATED}std`, source, true);
      this.log.info(`Loaded standard library signatures for ${version}.`);
      this.changed.fire();
    } catch (error) {
      this.log.warn(`Standard library completion is off: ${String(error)}`);
    }
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
  }
}

/** Fetched dependencies live in the package's own `.blood` folder. */
export function isLibraryPath(p: string): boolean {
  return p.includes('/.blood/');
}

function skipped(p: string): boolean {
  return /\/(?:node_modules|target|\.git)\//.test(p);
}

/** Whether a declaration has a file that can be opened. */
export function isRealFile(file: SourceFile): boolean {
  return !file.id.startsWith(GENERATED);
}
