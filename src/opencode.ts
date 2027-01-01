/** Adds the agent server to OpenCode's settings. Doesn't use the VS Code API. */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { type ParseError, applyEdits, modify, parse } from 'jsonc-parser';

export interface Server { command: string; args: string[]; env: Record<string, string> }

const NAME = 'blood-lens';
const isObject = (value: unknown): value is Record<string, any> => typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Writes the settings for every project, and returns the file. `opencode mcp add` can't do this for both versions:
 * OpenCode 2 needs `--global`, and OpenCode 1 refuses it.
 */
export function connectOpenCode({ command, args, env }: Server, environment: NodeJS.ProcessEnv = process.env): string {
  const folder = environment.OPENCODE_CONFIG_DIR || path.join(environment.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'opencode');
  const files = ['opencode.json', 'opencode.jsonc'].map((name) => path.join(folder, name)).filter((f) => fs.existsSync(f)).map((file) => {
    const text = fs.readFileSync(file, 'utf8'), errors: ParseError[] = [];
    const settings: unknown = text.trim() ? parse(text, errors, { allowTrailingComma: true }) : {};
    if (errors.length || !isObject(settings) || (settings.mcp !== undefined && !isObject(settings.mcp))) throw new Error(`OpenCode's settings have a mistake in them. Fix ${file}, then try again.`);
    const mcp = settings.mcp ?? {};
    // Every version reads the layout without `servers`, and older ones only that. A server may be called "servers" too.
    const nested = isObject(mcp.servers) && typeof mcp.servers.type !== 'string';
    const old = nested && mcp.servers[NAME] || mcp[NAME];
    return { file, text: text.trim() ? text : '{}', at: nested ? ['mcp', 'servers', NAME] : ['mcp', NAME], old };
  });
  const { file, text, at, old } = files.find((f) => f.old) ?? files[0]
    ?? { file: path.join(folder, 'opencode.json'), text: '{\n  "$schema": "https://opencode.ai/config.json"\n}\n', at: ['mcp', NAME], old: undefined };

  const { enabled, disabled, ...kept } = isObject(old) ? old : {} as Record<string, unknown>;
  const entry = { ...kept, type: 'local', command: [command, ...args], environment: env };
  const formattingOptions = { insertSpaces: !/^\t/m.test(text), tabSize: 2, eol: text.includes('\r\n') ? '\r\n' : '\n' };
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(file, applyEdits(text, modify(text, at, entry, { formattingOptions })));
  return file;
}
