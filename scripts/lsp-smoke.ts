#!/usr/bin/env bun
// Smoke-test `blood lsp --stdio` against a real Blood package.
// Usage: bun scripts/lsp-smoke.ts [workspace-root] [relative-file]

import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { DocumentSymbol, Hover, InitializeResult, Location, LocationLink, Position, WorkspaceSymbol } from 'vscode-languageclient';

interface Message {
  id?: number;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: unknown;
}

function isExecutable(p: string): boolean {
  try {
    return fs.statSync(p).isFile() && (fs.accessSync(p, fs.constants.X_OK), true);
  } catch {
    return false;
  }
}

function findBlood(): string | undefined {
  const envPath = process.env.BLOOD_PATH?.trim();
  if (envPath && isExecutable(envPath)) {
    return envPath;
  }
  for (const dir of (process.env.PATH ?? '').split(path.delimiter)) {
    if (!dir) continue;
    for (const name of process.platform === 'win32' ? ['blood.exe', 'blood.cmd', 'blood.bat'] : ['blood']) {
      const candidate = path.join(dir, name);
      if (isExecutable(candidate)) return candidate;
    }
  }
  const home = os.homedir();
  for (const candidate of [
    path.join(home, '.blood', 'bin', 'blood'),
    path.join(home, '.blood', 'default', 'blood'),
    path.join(home, '.local', 'bin', 'blood'),
    path.join(home, '.cargo', 'bin', 'blood'),
  ]) {
    if (isExecutable(candidate)) return candidate;
  }
  return undefined;
}

function findFirstBloodFile(root: string): string | undefined {
  const queue = [root];
  const ignored = new Set(['.git', 'node_modules', '.blood', 'target', 'dist']);
  while (queue.length > 0) {
    const dir = queue.shift()!;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name)) queue.push(path.join(dir, entry.name));
      } else if (entry.isFile() && entry.name.endsWith('.blood') && entry.name !== 'package.blood') {
        return path.relative(root, path.join(dir, entry.name));
      }
    }
  }
  return undefined;
}

function positionOf(text: string, needle: string, occurrence = 0): Position {
  let from = 0;
  let index = -1;
  for (let i = 0; i <= occurrence; i++) {
    index = text.indexOf(needle, from);
    if (index < 0) throw new Error(`Needle not found: ${needle}`);
    from = index + 1;
  }
  const before = text.slice(0, index);
  const lines = before.split('\n');
  return { line: lines.length - 1, character: lines[lines.length - 1].length };
}

function addOffset(pos: Position, delta: number): Position {
  return { line: pos.line, character: pos.character + delta };
}

const root = path.resolve(process.argv[2] ?? process.cwd());
const relFile = process.argv[3] ?? findFirstBloodFile(root);
if (!relFile) {
  console.error(`No .blood file found under ${root}`);
  process.exit(2);
}
const absFile = path.resolve(root, relFile);
if (!fs.existsSync(absFile)) {
  console.error(`File not found: ${absFile}`);
  process.exit(2);
}
const blood = findBlood();
if (!blood) {
  console.error('Blood executable not found (set BLOOD_PATH or install the toolchain).');
  process.exit(2);
}

const text = fs.readFileSync(absFile, 'utf8');
const rootUri = pathToFileURL(root).href;
const fileUri = pathToFileURL(absFile).href;

const proc = spawn(blood, ['lsp', '--stdio'], { cwd: root, stdio: ['pipe', 'pipe', 'pipe'] });
let buffer: Buffer = Buffer.alloc(0);
let nextId = 1;
const pending = new Map<number, (message: Message) => void>();
const diagnostics: unknown[] = [];

function send(message: object): void {
  const body = Buffer.from(JSON.stringify(message), 'utf8');
  proc.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
  proc.stdin.write(body);
}

function request<T>(method: string, params: unknown): Promise<T> {
  const id = nextId++;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`Timeout waiting for ${method}`));
    }, 20_000);
    pending.set(id, (message) => {
      clearTimeout(timer);
      if (message.error) reject(new Error(`${method} failed: ${JSON.stringify(message.error)}`));
      else resolve(message.result as T);
    });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

function notify(method: string, params: unknown): void {
  send({ jsonrpc: '2.0', method, params });
}

proc.stdout.on('data', (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  for (;;) {
    const headerEnd = buffer.indexOf('\r\n\r\n');
    if (headerEnd < 0) return;
    const header = buffer.subarray(0, headerEnd).toString('utf8');
    const match = /Content-Length:\s*(\d+)/i.exec(header);
    if (!match) return;
    const length = Number(match[1]);
    const bodyStart = headerEnd + 4;
    if (buffer.length < bodyStart + length) return;
    const body = buffer.subarray(bodyStart, bodyStart + length).toString('utf8');
    buffer = buffer.subarray(bodyStart + length);
    let message: Message;
    try {
      message = JSON.parse(body);
    } catch {
      continue;
    }
    const callback = message.id === undefined ? undefined : pending.get(message.id);
    if (callback) {
      pending.delete(message.id!);
      callback(message);
    } else if (message.method === 'textDocument/publishDiagnostics') {
      diagnostics.push(message.params);
    }
  }
});

let stderr = '';
proc.stderr.on('data', (chunk) => {
  stderr += chunk.toString();
});
proc.on('exit', (code, signal) => {
  for (const [, callback] of pending) {
    callback({ error: { message: `server exited (code=${code}, signal=${signal})` } });
  }
  pending.clear();
});

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

try {
  console.log(`Blood executable: ${blood}`);
  console.log(`Workspace: ${root}`);
  console.log(`Document: ${relFile}`);

  const init = await request<InitializeResult>('initialize', {
    processId: process.pid,
    rootUri,
    capabilities: {
      textDocument: {
        hover: { contentFormat: ['markdown', 'plaintext'] },
        definition: {},
        documentSymbol: { hierarchicalDocumentSymbolSupport: true },
      },
      workspace: { symbol: {} },
    },
    workspaceFolders: [{ uri: rootUri, name: path.basename(root) }],
  });
  assert(init?.capabilities?.hoverProvider, 'server did not advertise hoverProvider');
  assert(init?.capabilities?.definitionProvider, 'server did not advertise definitionProvider');
  assert(init?.capabilities?.documentSymbolProvider, 'server did not advertise documentSymbolProvider');
  console.log(`Capabilities: ${Object.keys(init.capabilities).join(', ')}`);

  notify('initialized', {});
  notify('textDocument/didOpen', {
    textDocument: { uri: fileUri, languageId: 'blood', version: 1, text },
  });

  const symbols = await request<DocumentSymbol[] | null>('textDocument/documentSymbol', {
    textDocument: { uri: fileUri },
  });
  assert(Array.isArray(symbols) && symbols.length > 0, 'documentSymbol returned no symbols');
  console.log(`Document symbols: ${symbols.length}`);

  const struct = /^pub struct (\w+)/m.exec(text);
  assert(struct, 'this file has no `pub struct` to look up; pass another one');
  const name = struct[1];
  const structPos = positionOf(text, struct[0]);
  const hoverPos = addOffset(structPos, 'pub struct '.length + 1);
  const hover = await request<Hover | null>('textDocument/hover', {
    textDocument: { uri: fileUri },
    position: hoverPos,
  });
  assert(hover && (typeof hover.contents === 'string' || Array.isArray(hover.contents) || hover.contents?.value),
    `hover returned nothing at ${hoverPos.line + 1}:${hoverPos.character + 1}`);
  console.log('Hover: ok');

  const usageNeedle = `-> ${name}`;
  const usageBase = positionOf(text, usageNeedle);
  const usagePos = addOffset(usageBase, '-> '.length + 1);
  const definition = await request<Location | (Location | LocationLink)[] | null>('textDocument/definition', {
    textDocument: { uri: fileUri },
    position: usagePos,
  });
  const locations = Array.isArray(definition) ? definition : definition ? [definition] : [];
  assert(locations.length > 0, `definition returned nothing at ${usagePos.line + 1}:${usagePos.character + 1}`);
  const [found] = locations;
  const [targetUri, targetRange] = 'uri' in found ? [found.uri, found.range] : [found.targetUri, found.targetRange];
  assert(targetUri === fileUri, `definition pointed to unexpected URI: ${targetUri}`);
  console.log(`Definition: ok (line ${targetRange.start.line + 1})`);

  const workspaceSymbols = await request<WorkspaceSymbol[] | null>('workspace/symbol', { query: name });
  assert(Array.isArray(workspaceSymbols), 'workspace/symbol did not return an array');
  console.log(`Workspace symbols: ${workspaceSymbols.length}`);

  await new Promise((resolve) => setTimeout(resolve, 300));
  console.log(`Diagnostics notifications received: ${diagnostics.length}`);

  await request('shutdown', null);
  notify('exit', null);
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      proc.kill();
      resolve();
    }, 2000);
    proc.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
  console.log('LSP smoke test passed.');
} catch (error) {
  console.error(`LSP smoke test failed: ${error instanceof Error ? error.message : String(error)}`);
  if (stderr.trim()) console.error(`Server stderr:\n${stderr}`);
  proc.kill();
  process.exitCode = 1;
}
