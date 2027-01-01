// Runs the built agent server the way an agent does, with a stand-in for `blood`.
import { afterAll, beforeAll, expect, test } from 'bun:test';
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as readline from 'node:readline';

const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'blood-lens-')));
const root = path.join(temp, 'app'), repo = path.resolve(import.meta.dir, '..');
const waiting = new Map<number, (message: any) => void>();
const notifications: any[] = [];
let server: ChildProcess, id = 0;

const ask = (method: string, params: object = {}): Promise<any> => new Promise((resolve) => {
  waiting.set(++id, resolve);
  server.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
});
const call = async (name: string, args: object): Promise<{ text: string; isError?: boolean }> => {
  const { result } = await ask('tools/call', { name, arguments: args });
  return { text: result.content[0].text, isError: result.isError };
};

beforeAll(() => {
  spawnSync(process.execPath, ['esbuild.ts'], { cwd: repo });
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'package.blood'), 'Package { name: "app" }\n');
  fs.writeFileSync(path.join(root, 'math.blood'), 'namespace app\nfn width() {\n    p.clone().x\n}\n');
  fs.writeFileSync(path.join(root, 'main.blood'), 'namespace app\npub fn main() {\n    p.shift(2.0)\n}\n');
  const blood = path.join(temp, 'blood');
  fs.writeFileSync(blood, `#!/bin/sh\nexec "${process.execPath}" "${path.join(repo, 'test/editor/fake-blood.ts')}" "$@"\n`, { mode: 0o755 });
  server = spawn('node', [path.join(repo, 'dist/mcp.js'), '--history', path.join(temp, 'history')], { env: { ...process.env, BLOOD_PATH: blood }, stdio: ['pipe', 'pipe', 'inherit'] });
  readline.createInterface({ input: server.stdout! }).on('line', (l) => {
    const m = JSON.parse(l);
    if (m.method) notifications.push(m);
    else waiting.get(m.id)?.(m);
  });
});
afterAll(() => {
  server.kill();
  fs.rmSync(temp, { recursive: true });
});

test('talks to old and new clients', async () => {
  const old = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } });
  expect(old.result).toMatchObject({ protocolVersion: '2025-06-18', capabilities: { tools: {} } });
  const meta = (v: string) => ({ _meta: { 'io.modelcontextprotocol/protocolVersion': v, 'io.modelcontextprotocol/clientCapabilities': {} } });
  expect((await ask('server/discover', meta('2026-07-28'))).result).toMatchObject({ resultType: 'complete', supportedVersions: expect.arrayContaining(['2026-07-28']) });
  expect((await ask('tools/list', meta('1900-01-01'))).error).toMatchObject({ code: -32022, data: { requested: '1900-01-01' } });
  expect((await ask('tools/list', meta('2026-07-28'))).result.tools.map((t: { name: string }) => t.name)).toEqual(['profile_program', 'run_benchmark', 'measurement_history']);
  expect((await ask('nothing')).error.code).toBe(-32601);
});

test('profiles, and compares after a change', async () => {
  const first = await call('profile_program', { package: root, entry: 'app.main' });
  expect(first.text).toContain('This one is saved as the starting point');
  expect(first.text).toContain('38.9%  math.blood:3  p.clone().x');
  expect(first.text).toContain('1,000 allocations, 64.0 kB  math.blood:3');
  expect(first.text).toContain('3 allocations, 96 B  app.main');

  const same = await call('profile_program', { package: path.join(root, 'main.blood'), entry: 'app.main' });
  expect(same.text).toContain('the code is the same as in the profile from just now, which took 1.02 s');

  fs.appendFileSync(path.join(root, 'main.blood'), '// faster\n');
  const second = await call('profile_program', { package: root, entry: 'app.main' });
  expect(second.text).toContain('Verdict: FASTER. 1.02 s → 562 ms (-45%)');
  expect(second.text).toContain('In total: 1,005 → 5 allocations, 64.2 kB → 160 B.');
  expect(second.text).toContain('1,000 → 0 allocations, 64.0 kB → 0 B  math.blood:3');
  expect(second.text).toMatch(/398 ms → 72\.8 ms {2}app\.width/);

  expect(second.text).not.toContain('has not changed');
  expect((await call('profile_program', { package: root, entry: 'app.main' })).text).toContain('The code has not changed since the profile from just now');

  const { text } = await call('measurement_history', { package: root });
  expect(text.match(/by an agent/g)).toHaveLength(4);
});

test('says there is no clear change', async () => {
  await call('run_benchmark', { package: root, name: 'app.bench_sum' });
  expect((await call('run_benchmark', { package: root, name: 'app.bench_sum' })).text).toContain('NO CLEAR CHANGE');
});

test('tells a client that wants to know that it is still measuring', async () => {
  const params = { name: 'run_benchmark', arguments: { package: root, name: 'app.bench_sum' } };
  await ask('tools/call', params);
  expect(notifications).toEqual([]);
  await ask('tools/call', { ...params, _meta: { progressToken: 'p' } });
  expect(notifications).toEqual([{ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: 'p', progress: 0, message: 'Measuring' } }]);
});

test('refuses what it can not run', async () => {
  expect(await call('profile_program', { package: root, entry: '--bin=/bin/sh' })).toMatchObject({ isError: true, text: expect.stringContaining('name of a function') });
  expect(await call('profile_program', { package: 'app', entry: 'app.main' })).toMatchObject({ isError: true, text: expect.stringContaining('absolute') });
  expect(await call('profile_program', { package: os.tmpdir(), entry: 'app.main' })).toMatchObject({ isError: true, text: expect.stringContaining('no package.blood') });
});
