#!/usr/bin/env bun
// Start VS Code on a small Blood package and run suite.ts in it.
// Set VSCODE_PATH to the VS Code executable when it isn't in a usual place. On Linux without a display, use `xvfb-run -a`.
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import type { Result } from './suite';

const here = path.dirname(fileURLToPath(import.meta.url));
const code = [process.env.VSCODE_PATH, '/Applications/Visual Studio Code.app/Contents/MacOS/Code', '/Applications/Visual Studio Code.app/Contents/MacOS/Electron', '/usr/share/code/code']
  .find((p) => p && fs.existsSync(p));
if (!code) {
  console.error('VS Code was not found. Set VSCODE_PATH.');
  process.exit(2);
}

// VS Code opens a socket in here, and macOS limits how long that path may be.
const temp = fs.realpathSync(fs.mkdtempSync(path.join(process.platform === 'win32' ? os.tmpdir() : '/tmp', 'bt-')));
const workspace = path.join(temp, 'app');
fs.mkdirSync(workspace);
fs.writeFileSync(path.join(workspace, 'package.blood'), 'Package {\n    name: "app"\n    \n}\n');
fs.writeFileSync(path.join(workspace, 'math.blood'), `namespace app

/// A point.
@derive(std.Json)
pub struct Point { pub x: f32, pub y: f32 = 0.0 }
pub enum Side { Left, Right }

pub fn Point.shift(p: Point, dx: f32) -> Point { Point { x: p.x + dx, y: p.y } }

pub fn width(side: Side, p: Point, name: str) -> f32 {
    let trimmed = name.trim()
    match side {
        .Left => p.clone().x
    }
}

struct Other { y: f32 }
fn unclear() -> f32 { mystery().y }

pub fn bench_sum(mut b: std.perf.Bencher) -> u64 { 0 }

test "moves" {
    let origin = Point { x: 0.0 }
    let moved = origin.shift(1.0)
    assert moved.x == 1.0
}

test "it fails" {
    assert 1u64 == 2u64
}
`);
fs.writeFileSync(path.join(workspace, 'main.blood'), 'namespace app\n\npub fn main() {\n    let p = Point { x: 1.0 }\n    let q = p.shift(2.0)\n}\n');
const fake = path.join(temp, 'blood');
fs.copyFileSync(path.join(here, 'fake-blood.ts'), `${fake}.ts`);
fs.writeFileSync(fake, `#!/bin/sh\nexec "${process.execPath}" "${fake}.ts" "$@"\n`, { mode: 0o755 });
const log = path.join(temp, 'calls.log');
fs.writeFileSync(log, '');
const results = path.join(temp, 'results.json');

// VS Code loads the suite with `require`, so it needs JavaScript.
const suite = path.join(temp, 'suite.js');
await build({ entryPoints: [path.join(here, 'suite.ts')], outfile: suite, bundle: true, external: ['vscode'], format: 'cjs', platform: 'node', target: 'node20', logLevel: 'error' });

const env: NodeJS.ProcessEnv = { ...process.env, BLOOD_PATH: fake, PATH: `${temp}${path.delimiter}${process.env.PATH}`, FAKE_BLOOD_LOG: log, BLOOD_TEST_WORKSPACE: workspace, BLOOD_TEST_RESULTS: results, BLOOD_TEST_DATA: path.join(temp, 'data'), OPENCODE_CONFIG_DIR: path.join(temp, 'opencode') };
delete env.ELECTRON_RUN_AS_NODE;
const run = spawnSync(code, [
  workspace, `--extensionDevelopmentPath=${path.resolve(here, '../..')}`, `--extensionTestsPath=${suite}`,
  `--user-data-dir=${path.join(temp, 'data')}`, `--extensions-dir=${path.join(temp, 'extensions')}`,
  '--disable-workspace-trust', '--skip-welcome', '--skip-release-notes', '--disable-gpu', '--disable-updates', '--no-sandbox',
], { env, encoding: 'utf8', timeout: 180_000 });

if (!fs.existsSync(results)) {
  console.error(run.stdout, run.stderr, run.error ?? '');
  console.error(`VS Code ended without results. Its files are in ${temp}.`);
  process.exit(1);
}
const list: Result[] = JSON.parse(fs.readFileSync(results, 'utf8'));
for (const r of list) console.log(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name}${r.ok ? '' : `\n     ${r.error}`}`);
const failed = list.filter((r) => !r.ok).length;
console.log(`${list.length - failed} passed, ${failed} failed. Files: ${temp}`);
process.exit(failed ? 1 : 0);
