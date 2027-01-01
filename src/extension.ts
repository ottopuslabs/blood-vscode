import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import {
  LanguageClient,
  LanguageClientOptions,
  ServerOptions,
  State,
  TransportKind,
} from 'vscode-languageclient/node';
import { registerAgents } from './agents';
import { History } from './history';
import { LanguageIndex } from './languageIndex';
import { registerLint } from './lint';
import { registerPerformance } from './performance';
import { registerProviders } from './providers';
import { registerTasks } from './tasks';
import { registerTesting } from './testing';
import { configuredBloodPath, findBlood } from './toolchain';

const CLIENT_ID = 'blood';
const CLIENT_NAME = 'Blood Language Server';
const OUTPUT_CHANNEL_NAME = 'Blood Language Server';

let outputChannel: vscode.LogOutputChannel;
let client: LanguageClient | undefined;
let clientLifecycle: Promise<void> = Promise.resolve();
let warnedMissingServer = false;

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

/** Returns whether the server is running. */
async function startClient(interactive: boolean): Promise<boolean> {
  if (!vscode.workspace.getConfiguration('blood').get<boolean>('languageServer.enabled', true)) {
    outputChannel.info('Blood language server is disabled (blood.languageServer.enabled = false).');
    return false;
  }
  if (!vscode.workspace.isTrusted) {
    outputChannel.info('Blood language server is off until you trust this workspace.');
    return false;
  }

  const executable = findBlood();
  if (!executable) {
    const configured = configuredBloodPath();
    const message = configured
      ? `Blood language server executable not found at "${configured}".`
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
    return false;
  }

  const folder = pickWorkspaceFolder();
  const cwd = folder?.uri.scheme === 'file' ? folder.uri.fsPath : undefined;

  const serverOptions: ServerOptions = {
    command: executable,
    // The client adds `--stdio` itself.
    args: ['lsp'],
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
  outputChannel.info(`Starting Blood language server: ${executable} lsp --stdio${cwd ? ` (cwd: ${cwd})` : ''}`);

  try {
    await nextClient.start();
    if (client === nextClient) {
      outputChannel.info('Blood language server started.');
    }
    return true;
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
    return false;
  }
}

function enqueueLifecycle<T>(operation: () => Promise<T>): Promise<T> {
  const next = clientLifecycle.then(operation, operation);
  clientLifecycle = next.then(() => undefined, () => undefined);
  return next;
}

function restartClient(interactive: boolean): Promise<boolean> {
  return enqueueLifecycle(async () => {
    await stopClient();
    return startClient(interactive);
  });
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  outputChannel = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME, { log: true });
  context.subscriptions.push(outputChannel);

  // Two extensions with code for Blood would each start a server and answer everything twice. One with only a grammar is fine.
  const other = vscode.extensions.all.find(({ id, packageJSON }) => id !== context.extension.id && packageJSON.main &&
    packageJSON.contributes?.languages?.some?.((l: { id?: string }) => l.id === 'blood'))?.id;
  if (other) {
    const message = `"${other}" also handles .blood files, so Blood Lens is off. Uninstall "${other}" and reload the window to use Blood Lens.`;
    outputChannel.warn(message);
    void vscode.window.showWarningMessage(message, 'Show It').then((choice) => {
      if (choice) {
        void vscode.commands.executeCommand('workbench.extensions.search', `@installed ${other}`);
      }
    });
    return;
  }

  const index = new LanguageIndex(context.globalStorageUri, outputChannel);
  const history = new History(path.join(context.globalStorageUri.fsPath, 'history'));
  context.subscriptions.push(
    index,
    registerProviders(index, () => client?.state === State.Running),
    registerLint(index),
    registerTasks(index),
    registerPerformance(context, index, history),
    registerAgents(context, history),
    registerTesting(index),
    vscode.workspace.onDidGrantWorkspaceTrust(() => void restartClient(true)),
    vscode.commands.registerCommand('blood.restartLanguageServer', async () => {
      warnedMissingServer = false;
      if (await restartClient(true)) {
        outputChannel.info('Blood language server restarted.');
      }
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

  await enqueueLifecycle(() => startClient(true));
}

export async function deactivate(): Promise<void> {
  await enqueueLifecycle(stopClient);
}
