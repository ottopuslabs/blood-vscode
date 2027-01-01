#!/usr/bin/env bun
// Stands in for `blood` in the editor tests. Its answers copy the shape of what Blood 0.0.28 printed for pulse.
import * as fs from 'node:fs';
import * as path from 'node:path';

interface Message {
  id?: number;
  method?: string;
  params?: any;
}

const args = process.argv.slice(2);
if (process.env.FAKE_BLOOD_LOG) fs.appendFileSync(process.env.FAKE_BLOOD_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
const print = (value: unknown, code = 0) => {
  process.stdout.write(JSON.stringify(value) + '\n');
  process.exitCode = code;
};
const lineOf = (file: string, needle: string) => fs.readFileSync(path.join(process.cwd(), file), 'utf8').split('\n').findIndex((l) => l.includes(needle)) + 1;

switch (args[0]) {
  case '--version':
    process.stdout.write('blood 0.0.28 (fake)\n');
    break;
  case 'map':
    print([
      { name: 'std.text.trim', kind: 'fn', file: 'std/text.blood', sig: 'pub fn std.text.trim(s: str) -> str', doc: 'Drop outer white space.' },
      { name: 'std.Vec.len', kind: 'fn', file: 'std/vec.blood', sig: 'pub fn std.Vec.len<T: ?Discard>(v: std.Vec<T>) -> u64' },
    ]);
    break;
  case 'check': {
    const ok = !fs.readFileSync(path.join(process.cwd(), 'math.blood'), 'utf8').includes('broken_name');
    print({ ok, diagnostics: [] }, ok ? 0 : 1);
    break;
  }
  case 'test': {
    const names = args.slice(1).filter((a) => !a.startsWith('--'));
    print({
      ok: false, exit_code: 1, refusals: [], exclusions: [],
      choices: names.map((name) => ({
        name, path: 'math.blood', cached: false, refusal: '',
        observation: name.endsWith('fails')
          ? { engine: 'native', stop: 'Failed', detail: `blood failure: assert failed in app:${name} (math.blood:${lineOf('math.blood', '1u64 == 2u64')})\n1 != 2\n`, stdout: '', stderr: '', rerun: `blood test '${name}' --engine native` }
          : { engine: 'native', stop: 'Complete', detail: '', stdout: '', stderr: '', rerun: '' },
      })),
    }, 1);
    break;
  }
  case 'lint': {
    const source = fs.readFileSync(path.join(process.cwd(), args.at(-1)!));
    const at = source.indexOf('p.clone()');
    print({
      schema_version: 1, count: 1, errors: 0, warnings: 0, advice: 1,
      findings: [{ rule: 'needless_clone', severity: 'advice', span: { file: 'math.blood', byte_lo: at, byte_hi: at + 9, snippet: 'p.clone()' }, message: 'copy passed to a read-borrow parameter', suggestion: 'remove the copy', fixable: false }],
    }, 1);
    break;
  }
  case 'bench':
    print({ ok: true, benchmarks: [{ name: args.at(-1), stats: { median_ns_per_iter: 1.6356902, p95_ns_per_iter: 1.69, allocs_per_iter: 0 } }] });
    break;
  case 'profile': {
    const has = (mark: string) => lineOf('main.blood', mark) > 0;
    const faster = has('// faster');
    print({
      ok: true, summary: { wall_ms: faster ? 562 : 1024.3, mad_pct: 0.3, heap_allocs: faster ? 5 : 1005, heap_bytes: faster ? 160 : 64160 }, note: null, failure: null,
      samples: { total_samples: faster ? 386 : 772, hot_lines: [
        { fn_name: 'std.compress.deflate.plan_run_long', file: 'std/compress/deflate/encode/dp.blood', line: 323, samples: 81, self_pct: 10.49 },
        { fn_name: 'app.width', file: path.join(fs.realpathSync(process.cwd()), 'math.blood'), line: lineOf('math.blood', 'p.clone()'), samples: faster ? 50 : 300, self_pct: 38.9 },
        // Slower once the test has edited the file.
        ...[has('// edited') ? 200 : 10].map((samples) => ({ fn_name: 'app.main', file: 'main.blood', line: lineOf('main.blood', 'p.shift'), samples, self_pct: samples / 7.72 })),
      ] },
      alloc: { runtime_sites: [
        // Blood lists a line once for each size of element.
        ...faster ? [] : [600, 400].map((count) => ({ fn_name: 'app:app.width', loc: `math.blood:${lineOf('math.blood', 'p.clone()')}`, elem_size: 8, count, bytes: count * 64, caller: 'app_app.width', first_non_std: 'app_app.width' })),
        { fn_name: 'std.push_u64_large', loc: 'std/text/fmt.blood:156', elem_size: 1, count: 3, bytes: 96, caller: 'std.text.push_u64', first_non_std: 'app_app.main' },
        { fn_name: 'std.map_init', loc: 'std/map.blood:161', elem_size: 4, count: 2, bytes: 64, caller: null, first_non_std: null },
      ] },
    });
    break;
  }
  case 'show':
    print({ target: 'app.Point', binding: 'app.Point', count: 1, items: [{ name: 'app.Json_for_Point', source: 'namespace app;\n\nimpl std.Json for Point {}' }] });
    break;
  case 'lsp':
    serve();
    break;
  default:
    print({ ok: false, error: 'unknown', message: `no answer for ${args[0]}` }, 2);
}

function serve() {
  let buffer: Buffer = Buffer.alloc(0);
  const send = (message: object) => {
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', ...message }));
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
  };
  const range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };
  process.stdin.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    for (;;) {
      const head = buffer.indexOf('\r\n\r\n');
      if (head < 0) return;
      const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, head).toString())![1]);
      if (buffer.length < head + 4 + length) return;
      const m: Message = JSON.parse(buffer.subarray(head + 4, head + 4 + length).toString());
      buffer = buffer.subarray(head + 4 + length);
      if (m.method === 'initialize') {
        send({ id: m.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true, definitionProvider: true, documentSymbolProvider: true, workspaceSymbolProvider: true, foldingRangeProvider: true } } });
      } else if (m.method === 'textDocument/didOpen') {
        send({ method: 'textDocument/publishDiagnostics', params: { uri: m.params.textDocument.uri, diagnostics: [{ range, message: 'from the server', severity: 1, source: 'blood' }] } });
      } else if (m.method === 'textDocument/hover') {
        send({ id: m.id, result: { contents: 'hover from the server' } });
      } else if (m.method === 'textDocument/definition') {
        send({ id: m.id, result: { uri: m.params.textDocument.uri, range } });
      } else if (m.method === 'exit') {
        process.exit(0);
      } else if (m.id !== undefined && m.method) {
        send({ id: m.id, result: m.method === 'shutdown' ? null : [] });
      }
    }
  });
}
