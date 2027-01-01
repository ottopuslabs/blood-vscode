import { afterEach, beforeEach, expect, test } from 'bun:test';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { connectOpenCode } from '../src/opencode';

const server = { command: '/Apps/VS Code', args: ['/data/mcp.js', '--history', '/data/h'], env: { ELECTRON_RUN_AS_NODE: '1' } };
const entry = { type: 'local', command: ['/Apps/VS Code', '/data/mcp.js', '--history', '/data/h'], environment: { ELECTRON_RUN_AS_NODE: '1' } };
let folder: string;
const file = (name: string) => path.join(folder, name);
const read = (name: string) => JSON.parse(fs.readFileSync(file(name), 'utf8'));
const connect = () => connectOpenCode(server, { OPENCODE_CONFIG_DIR: folder });

beforeEach(() => { folder = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-')), 'config'); });
afterEach(() => fs.rmSync(path.dirname(folder), { recursive: true }));

test('makes the settings file when there is none', () => {
  expect(connect()).toBe(file('opencode.json'));
  expect(read('opencode.json')).toEqual({ $schema: 'https://opencode.ai/config.json', mcp: { 'blood-lens': entry } });
});

test('finds the folder the way OpenCode does', () => {
  const env = { XDG_CONFIG_HOME: path.dirname(folder) };
  expect(connectOpenCode(server, env)).toBe(path.join(path.dirname(folder), 'opencode', 'opencode.json'));
});

test('keeps comments and other settings', () => {
  fs.mkdirSync(folder);
  fs.writeFileSync(file('opencode.jsonc'), '{\n  // my model\n  "model": "a/b",\n  "mcp": {\n    "other": { "type": "remote", "url": "https://x.test" },\n  },\n}\n');
  expect(connect()).toBe(file('opencode.jsonc'));
  const text = fs.readFileSync(file('opencode.jsonc'), 'utf8');
  expect(text).toContain('// my model');
  expect(Bun.JSONC.parse(text)).toEqual({ model: 'a/b', mcp: { other: { type: 'remote', url: 'https://x.test' }, 'blood-lens': entry } });
  expect(fs.existsSync(file('opencode.json'))).toBe(false);
});

test('follows the layout of OpenCode 2 when the file uses it', () => {
  fs.mkdirSync(folder);
  fs.writeFileSync(file('opencode.json'), '{ "mcp": { "servers": {} } }');
  connect();
  expect(read('opencode.json')).toEqual({ mcp: { servers: { 'blood-lens': entry } } });
});

test('updates its own entry, wherever it is, and turns it on', () => {
  fs.mkdirSync(folder);
  fs.writeFileSync(file('opencode.json'), '{}');
  fs.writeFileSync(file('opencode.jsonc'), JSON.stringify({ mcp: { 'blood-lens': { ...entry, command: ['old'], enabled: false, timeout: 9000 } } }));
  connect();
  connect();
  expect(read('opencode.json')).toEqual({});
  expect(read('opencode.jsonc')).toEqual({ mcp: { 'blood-lens': { ...entry, timeout: 9000 } } });
});

test('leaves a file it can not read alone', () => {
  fs.mkdirSync(folder);
  for (const broken of ['{ "mcp": ', '[]', '{ "mcp": "x" }']) {
    fs.writeFileSync(file('opencode.json'), broken);
    expect(connect).toThrow('opencode.json');
    expect(fs.readFileSync(file('opencode.json'), 'utf8')).toBe(broken);
  }
});
