import * as fs from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { History } from './history';
import { type Server, connectOpenCode } from './opencode';
import { configuredBloodPath, findBlood, reportError } from './toolchain';

/** Text that arrives before the shell's prompt shows up twice. Not every shell says when it's ready. */
function ready(terminal: vscode.Terminal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      listener?.dispose();
      resolve();
    };
    const timer = setTimeout(done, 4000);
    const listener = vscode.window.onDidChangeTerminalShellIntegration?.((e) => {
      if (e.terminal === terminal) setTimeout(done, 300);
    });
  });
}

/** Offers the measurements to coding agents, through the server in mcp.ts. */
export function registerAgents(context: vscode.ExtensionContext, history: History): vscode.Disposable {
  const bundled = path.join(context.extensionPath, 'dist', 'mcp.js');
  // An agent's settings outlive this version of the extension, and its folder has the version in its name.
  const copy = path.join(context.globalStorageUri.fsPath, 'blood-lens-mcp.js');
  const install = () => {
    fs.mkdirSync(path.dirname(copy), { recursive: true });
    fs.copyFileSync(bundled, copy);
  };
  try {
    if (fs.existsSync(copy)) install();
  } catch {
    // The copy from before still works.
  }

  // VS Code can run it as Node, so Node doesn't have to be installed.
  const server = (script: string): Server => {
    const configured = configuredBloodPath() && findBlood();
    return { command: process.execPath, args: [script, '--history', history.folder], env: { ELECTRON_RUN_AS_NODE: '1', ...configured && { BLOOD_PATH: configured } } };
  };

  const connect = async () => {
    const pick = await vscode.window.showQuickPick([
      { label: 'Claude Code', description: 'adds Blood Lens to your Claude Code settings', id: 'claude' },
      { label: 'OpenCode', description: 'adds Blood Lens to your OpenCode settings', id: 'opencode' },
      { label: 'Another agent', description: 'copies the settings most agents accept', id: 'json' },
    ], { title: 'Let a coding agent profile and benchmark your Blood code' });
    if (!pick) return;
    install();
    const { command, args, env } = server(copy);
    if (pick.id === 'opencode') {
      const file = connectOpenCode({ command, args, env });
      const open = 'Open Settings';
      void vscode.window.showInformationMessage('Added Blood Lens to OpenCode. Restart OpenCode if it\'s open.', open).then((choice) => {
        if (choice) void vscode.window.showTextDocument(vscode.Uri.file(file));
      });
      return;
    }
    if (pick.id === 'claude') {
      const quote = (s: string) => `'${s.replace(/'/g, process.platform === 'win32' ? '\'\'' : '\'\\\'\'')}'`;
      const terminal = vscode.window.createTerminal('Connect Claude Code');
      terminal.show();
      await ready(terminal);
      terminal.sendText(['claude mcp add --scope user blood-lens', ...Object.entries(env).map(([k, v]) => `-e ${quote(`${k}=${v}`)}`), '--', ...[command, ...args].map(quote)].join(' '));
      void vscode.window.showInformationMessage('When the terminal says "Added", start a new Claude Code session. Sessions that are already open don\'t see Blood Lens.');
      return;
    }
    await vscode.env.clipboard.writeText(JSON.stringify({ mcpServers: { 'blood-lens': { command, args, env } } }, null, 2));
    void vscode.window.showInformationMessage('Copied. Paste it into your agent\'s MCP settings, then restart the agent.');
  };

  const disposables = [vscode.commands.registerCommand('blood.connectAgent', () => connect().catch((e) => reportError('Blood', e)))];
  // VS Code 1.101 and newer can offer it to the agents inside VS Code without any settings.
  if (typeof vscode.lm?.registerMcpServerDefinitionProvider === 'function') {
    disposables.push(vscode.lm.registerMcpServerDefinitionProvider('blood-lens', {
      provideMcpServerDefinitions: () => {
        if (!vscode.workspace.isTrusted) return [];
        const { command, args, env } = server(bundled);
        return [new vscode.McpStdioServerDefinition('Blood Lens', command, args, env, context.extension.packageJSON.version)];
      },
    }));
  }
  return vscode.Disposable.from(...disposables);
}
