import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  TransportKind,
} from 'vscode-languageclient/node';

const CLIENT_ID = 'blood';
const CLIENT_NAME = 'Blood Language Server';
const OUTPUT_CHANNEL_NAME = 'Blood Language Server';

let outputChannel: vscode.LogOutputChannel;
let client: LanguageClient | undefined;
let clientLifecycle: Promise<void> = Promise.resolve();
let warnedMissingServer = false;

interface LanguageServerSettings {
  enabled: boolean;
  path: string;
}

function readSettings(): LanguageServerSettings {
  const config = vscode.workspace.getConfiguration('blood');
  return {
    enabled: config.get<boolean>('languageServer.enabled', true),
    path: (config.get<string>('languageServer.path', '') ?? '').trim(),
  };
}

function expandHome(p: string): string {
  if (p === '~') {
    return os.homedir();
  }
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function isExecutableFile(p: string): boolean {
  try {
    if (!fs.statSync(p).isFile()) {
      return false;
    }
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function searchPathForBlood(): string | undefined {
  const pathValue = process.env.PATH ?? '';
  const extensions = process.platform === 'win32'
    ? (process.env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';')
    : [''];

  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) {
      continue;
    }
    for (const ext of extensions) {
      const candidate = path.join(dir, `blood${ext}`);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

function findBloodExecutable(configuredPath: string): string | undefined {
  if (configuredPath) {
    const expanded = expandHome(configuredPath);
    if (isExecutableFile(expanded)) {
      return expanded;
    }
    // A bare command name is resolved through PATH when spawned.
    if (!expanded.includes('/') && !expanded.includes('\\')) {
      return expanded;
    }
    return undefined;
  }

  const envPath = process.env.BLOOD_PATH?.trim();
  if (envPath) {
    const expanded = expandHome(envPath);
    if (isExecutableFile(expanded)) {
      return expanded;
    }
  }

  const fromPath = searchPathForBlood();
  if (fromPath) {
    return fromPath;
  }

  const home = os.homedir();
  const candidates = [
    path.join(home, '.blood', 'bin', 'blood'),
    path.join(home, '.blood', 'default', 'blood'),
    path.join(home, '.local', 'bin', 'blood'),
    path.join(home, '.cargo', 'bin', 'blood'),
    '/usr/local/bin/blood',
    '/opt/homebrew/bin/blood',
  ];

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

function pickWorkspaceFolder(): vscode.WorkspaceFolder | undefined {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    return undefined;
  }
  for (const folder of folders) {
    if (folder.uri.scheme === 'file' && fs.existsSync(path.join(folder.uri.fsPath, 'package.blood'))) {
      return folder;
    }
  }
  return folders.find((folder) => folder.uri.scheme === 'file') ?? folders[0];
}

async function stopClient(): Promise<void> {
  const current = client;
  client = undefined;
  if (!current) {
    return;
  }
  try {
    await current.stop();
  } catch (error) {
    outputChannel.warn(`Failed to stop Blood language server cleanly: ${String(error)}`);
  }
}

async function startClient(interactive: boolean): Promise<void> {
  const settings = readSettings();
  if (!settings.enabled) {
    outputChannel.info('Blood language server is disabled (blood.languageServer.enabled = false).');
    return;
  }

  const executable = findBloodExecutable(settings.path);
  if (!executable) {
    const message = settings.path
      ? `Blood language server executable not found at "${settings.path}".`
      : 'Blood language server executable not found. Install the Blood toolchain or set "blood.languageServer.path".';
    outputChannel.warn(message);
    if (interactive && !warnedMissingServer) {
      warnedMissingServer = true;
      void vscode.window.showWarningMessage(message, 'Open Settings').then((choice) => {
        if (choice === 'Open Settings') {
          void vscode.commands.executeCommand('workbench.action.openSettings', 'blood.languageServer.path');
        }
      });
    }
    return;
  }

  const folder = pickWorkspaceFolder();
  const cwd = folder?.uri.scheme === 'file' ? folder.uri.fsPath : undefined;

  const serverOptions: ServerOptions = {
    command: executable,
    args: ['lsp', '--stdio'],
    transport: TransportKind.stdio,
    options: { cwd },
  };

  const clientOptions: LanguageClientOptions = {
    documentSelector: [
      { scheme: 'file', language: 'blood' },
      { scheme: 'untitled', language: 'blood' },
    ],
    workspaceFolder: folder,
    outputChannel,
    traceOutputChannel: outputChannel,
  };

  const nextClient = new LanguageClient(CLIENT_ID, CLIENT_NAME, serverOptions, clientOptions);
  client = nextClient;
  outputChannel.info(
    `Starting Blood language server: ${executable} lsp --stdio${cwd ? ` (cwd: ${cwd})` : ''}`,
  );

  try {
    await nextClient.start();
    if (client === nextClient) {
      outputChannel.info('Blood language server started.');
    }
  } catch (error) {
    if (client === nextClient) {
      client = undefined;
    }
    const message = `Failed to start Blood language server (${executable}): ${error instanceof Error ? error.message : String(error)}`;
    outputChannel.error(message);
    if (interactive) {
      void vscode.window.showErrorMessage(message, 'Show Log').then((choice) => {
        if (choice === 'Show Log') {
          outputChannel.show(true);
        }
      });
    }
  }
}

function enqueueLifecycle(operation: () => Promise<void>): Promise<void> {
  const next = clientLifecycle.then(operation, operation);
  clientLifecycle = next.catch(() => undefined);
  return next;
}

function restartClient(interactive: boolean): Promise<void> {
  return enqueueLifecycle(async () => {
    await stopClient();
    await startClient(interactive);
  });
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  outputChannel = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME, { log: true });
  context.subscriptions.push(outputChannel);

  context.subscriptions.push(
    vscode.commands.registerCommand('blood.restartLanguageServer', async () => {
      await restartClient(true);
      outputChannel.info('Blood language server restarted.');
    }),
    vscode.commands.registerCommand('blood.showLanguageServerLog', () => {
      outputChannel.show(true);
    }),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('blood.languageServer') || event.affectsConfiguration('blood.trace.server')) {
        void restartClient(false);
      }
    }),
  );

  await enqueueLifecycle(async () => {
    await startClient(true);
  });
}

export async function deactivate(): Promise<void> {
  await enqueueLifecycle(async () => {
    await stopClient();
  });
}
