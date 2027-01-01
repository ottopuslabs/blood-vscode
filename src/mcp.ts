/** Lets coding agents measure: a Model Context Protocol server on stdin and stdout. It runs outside VS Code and shares the history with it. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import * as readline from 'node:readline';
import { locateBlood, parseBloodJson, spawnBlood } from './blood';
import { History } from './history';
import {
  BENCH_THRESHOLD, ProfileReport, BenchReport, ago, allocsFromTo, counted, duration, fromTo, ownSources, percentChange, profileCommand, profileVerdict, tooUneven,
  readBench, readProfile, realPath, verdict, view, heapChanged, ProfileRecord, ProfileView, Verdict, LineView,
} from './measure';

declare const VERSION: string;

const MODERN = '2026-07-28';
const LEGACY = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
const INSTRUCTIONS = `Measures Blood programs, line by line.
Before you change Blood code to make it faster or allocate less, call profile_program (or run_benchmark) to see where the cost is and to save a starting point. After the change, call it again with the same arguments: it compares the two.
Only tell the user that something got faster if the verdict says so, and quote the measured times. If the verdict is "no clear change", say that. These tools don't check that the program is still correct: run \`blood test\` for that.
To see what the standard library offers, run \`blood guide std\` or \`blood show NAME\` instead of searching the disk.
The user sees each profile on the lines of their code in VS Code.`;

const text = (description: string) => ({ type: 'string', description });
const PACKAGE = text('Absolute path of the Blood package: the folder with package.blood, or anything in it.');
const TOOLS = [
  {
    name: 'profile_program', title: 'Profile a Blood program',
    description: 'Runs a Blood program several times and reports how long it takes, which lines take the time and which lines allocate. Compares with the last profile of the same program and arguments from before the code changed, and says whether the change made it faster. Needs a run of at least a few hundred milliseconds for times by line.',
    inputSchema: {
      type: 'object', required: ['package', 'entry'], additionalProperties: false,
      properties: { package: PACKAGE, entry: text('The function to start, such as app.main.'), args: { type: 'array', items: { type: 'string' }, description: 'Arguments for the program. Keep them the same to compare.' } },
    },
  },
  {
    name: 'run_benchmark', title: 'Run a Blood benchmark',
    description: 'Runs one bench_* function and reports the time and allocations per iteration, compared with its last run.',
    inputSchema: { type: 'object', required: ['package', 'name'], additionalProperties: false, properties: { package: PACKAGE, name: text('The benchmark, such as app.bench_parse.') } },
  },
  {
    name: 'measurement_history', title: 'List earlier measurements', annotations: { readOnlyHint: true },
    description: 'Lists saved profiles and benchmark results of a Blood package, by the user and by agents, newest first.',
    inputSchema: { type: 'object', required: ['package'], additionalProperties: false, properties: { package: PACKAGE } },
  },
];

const at = process.argv.indexOf('--history');
const history = new History(at > 0 && process.argv[at + 1] ? process.argv[at + 1] : path.join(__dirname, 'history'));

const WORDS: Record<Verdict, string> = { faster: 'FASTER', slower: 'SLOWER', unclear: 'NO CLEAR CHANGE. The difference is small enough to be chance' };
const UNEVEN = 'NO CLEAR CHANGE. The runs varied too much to tell, usually because the computer is busy. Measure again when it is idle';
const list = (title: string, rows: string[], most = 15) =>
  rows.length ? `\n${title}:\n${rows.slice(0, most).map((r) => `  ${r}`).join('\n')}${rows.length > most ? `\n  and ${rows.length - most} more` : ''}\n` : '';

export function describeProfile(v: ProfileView, same?: ProfileRecord): string {
  const { record, before } = v;
  const where = (file: string, line: number) => {
    const code = record.sources[file]?.split('\n')[line - 1]?.trim().slice(0, 100);
    return `${path.relative(record.root, file)}:${line}${code ? `  ${code}` : ''}`;
  };
  const own = [...v.lines].filter(([file]) => record.sources[file] !== undefined).flatMap(([file, lines]) => [...lines].map(([line, l]) => ({ file, line, ...l })));
  const rows = (keep: (l: LineView) => boolean, size: (l: LineView) => number, label: (l: LineView) => string) =>
    own.filter(keep).sort((a, b) => size(b) - size(a)).map((l) => `${label(l)}  ${where(l.file, l.line)}`);
  const libraryTime = record.hot.filter((l) => record.sources[l.file] === undefined).reduce((sum, l) => sum + l.self_pct, 0);

  let out = `${[record.entry, ...record.args].join(' ')}: ${duration(record.wallMs * 1e6)}${record.heap ? `, ${counted(record.heap)}` : ''}\n`;
  if (before) {
    out += `Verdict: ${tooUneven(before, record) ? UNEVEN : WORDS[profileVerdict(before, record)]}. ${duration(before.wallMs * 1e6)} → ${duration(record.wallMs * 1e6)} (${percentChange(before.wallMs, record.wallMs)}) since the profile from ${ago(before.at)}, before the last change to the code.\n`;
    if (same && same.at > before.at) out += `The code has not changed since the profile from ${ago(same.at)}, which took ${duration(same.wallMs * 1e6)}, so both are compared with the code before that.\n`;
    if (heapChanged(before, record)) out += `In total: ${allocsFromTo(before.heap!, record.heap!)}.\n`;
    if (v.disturbed) out += 'The computer was busy during one of the two runs, so times by line are not compared. Profile again to retry.\n';
  } else if (same) {
    out += `Verdict: none, the code is the same as in the profile from ${ago(same.at)}, which took ${duration(same.wallMs * 1e6)}. Change it, then profile again to compare.\n`;
  } else out += 'Verdict: none, there is no profile of earlier code to compare with. This one is saved as the starting point.\n';
  out += list('Functions whose time clearly changed', v.functions.map(({ name, change }) => `${fromTo(change)}  ${name}`));
  out += list('Lines whose time clearly changed', rows((l) => !!l.time, (l) => Math.abs((l.time!.before ?? 0) - l.time!.after), (l) => fromTo(l.time!)));
  out += list('Lines whose allocations changed', rows((l) => !!l.allocsBefore, (l) => Math.abs(l.allocsBefore!.bytes - l.allocs!.bytes), (l) => allocsFromTo(l.allocsBefore!, l.allocs!)));
  out += list('Where the time goes, in this package', rows((l) => l.percent >= 1, (l) => l.percent, (l) => `${l.percent.toFixed(1)}%`));
  if (!record.hot.length) out += '\nThe program ended too quickly to see which lines take the time. Use arguments that keep it busy for about a second.\n';
  else if (libraryTime >= 1) out += `\nLibraries take ${libraryTime.toFixed(1)}% of the time.\n`;
  // Blood can't place every sample, mostly in the system's allocator.
  const placed = record.hot.reduce((sum, l) => sum + l.self_pct, 0);
  if (record.hot.length && placed < 95) out += `For the other ${(100 - placed).toFixed(0)}%, Blood could not tell the line.\n`;
  out += list('What allocates, in this package', rows((l) => !!l.allocs?.count, (l) => l.allocs!.bytes, (l) => counted(l.allocs!)));
  out += list('What libraries allocate, by the function that calls them (Blood does not tell the line)',
    v.library.filter((l) => l.allocs.count || l.before).map((l) => `${l.before ? allocsFromTo(l.before, l.allocs) : counted(l.allocs)}  ${l.name || 'unknown caller'}`));
  return out;
}

function packageOf(from: unknown): string {
  if (typeof from !== 'string' || !path.isAbsolute(from)) throw new Error('`package` must be an absolute path.');
  for (let dir = realPath(from); ; dir = path.dirname(dir)) {
    if (fs.existsSync(path.join(dir, 'package.blood'))) return dir;
    if (dir === path.dirname(dir)) throw new Error(`There is no package.blood at or above ${from}.`);
  }
}

/** Also keeps a name from being read as an option of `blood`. */
function nameOf(value: unknown, what: string): string {
  if (typeof value !== 'string' || !/^[\p{L}_][\p{L}\p{N}_.]*$/u.test(value)) throw new Error(`\`${what}\` must be the name of a function, such as app.main.`);
  return value;
}

async function blood<T>(args: string[], cwd: string, signal: AbortSignal): Promise<T> {
  const command = locateBlood();
  if (!command) throw new Error('The `blood` command was not found. Install Blood, or set BLOOD_PATH for this server.');
  return parseBloodJson<T>(args[0], await spawnBlood(command, args, cwd, signal));
}

const CALLS: Record<string, (args: Record<string, unknown>, signal: AbortSignal) => Promise<string>> = {
  async profile_program({ package: from, entry: name, args: given = [] }, signal) {
    const root = packageOf(from), entry = nameOf(name, 'entry');
    if (!Array.isArray(given) || !given.every((a) => typeof a === 'string')) throw new Error('`args` must be a list of strings.');
    const about = { root, entry, args: given as string[], by: 'agent' as const, sources: ownSources(root) };
    const record = readProfile(await blood<ProfileReport>(profileCommand(entry, about.args), root, signal), about);
    history.add(record);
    return describeProfile(view(record, history.before(record)), history.same(record));
  },
  async run_benchmark({ package: from, name }, signal) {
    const root = packageOf(from), benchmark = nameOf(name, 'name');
    const results = readBench(await blood<BenchReport>(['bench', '--json', benchmark], root, signal), root, 'agent');
    if (!results.length) throw new Error(`There is no benchmark called ${benchmark}.`);
    return results.map((r) => {
      const [last] = history.benches(root, r.name);
      history.add(r);
      const now = `${r.name}: ${duration(r.medianNs)} and ${Number(r.allocs.toFixed(2))} allocations per iteration.\n`;
      return last
        ? `${now}Verdict: ${WORDS[verdict(last.medianNs, r.medianNs, BENCH_THRESHOLD)]}. ${duration(last.medianNs)} → ${duration(r.medianNs)} (${percentChange(last.medianNs, r.medianNs)}), and ${Number(last.allocs.toFixed(2))} → ${Number(r.allocs.toFixed(2))} allocations, since the run from ${ago(last.at)}.\n`
        : `${now}Verdict: none, this is the first run. It is saved as the starting point.\n`;
    }).join('\n');
  },
  async measurement_history({ package: from }) {
    const root = packageOf(from);
    const by = (r: { by: string; at: number }) => `${ago(r.at)}, by ${r.by === 'agent' ? 'an agent' : 'the user'}`;
    return `${root}\n` + (list('Profiles', history.profiles(root).map((r) => `${duration(r.wallMs * 1e6)}${r.heap ? `, ${counted(r.heap)}` : ''}  ${[r.entry, ...r.args].join(' ')}  ${by(r)}`), 30)
      + list('Benchmarks', history.benches(root).map((r) => `${duration(r.medianNs)}  ${r.name}  ${by(r)}`), 30) || 'Nothing has been measured yet.\n');
  },
};

interface Message { id?: string | number; method?: string; params?: any }
class RpcError extends Error {
  constructor(readonly code: number, message: string, readonly data?: unknown) { super(message); }
}

const running = new Map<string | number, AbortController>();
/** Two measurements at once would slow each other down. */
let turn: Promise<unknown> = Promise.resolve();

async function answer({ id, method, params }: Message): Promise<object> {
  const version = params?._meta?.['io.modelcontextprotocol/protocolVersion'];
  if (version !== undefined && version !== MODERN) throw new RpcError(-32022, 'Unsupported protocol version', { supported: [MODERN, ...LEGACY], requested: version });
  const serverInfo = { name: 'blood-lens', title: 'Blood Lens', version: VERSION };
  const about = { resultType: 'complete', _meta: { 'io.modelcontextprotocol/serverInfo': serverInfo } };
  const cached = { ...about, ttlMs: 3_600_000, cacheScope: 'public' };
  switch (method) {
    case 'server/discover':
      return { ...cached, supportedVersions: [MODERN, ...LEGACY], capabilities: { tools: {} }, instructions: INSTRUCTIONS };
    case 'initialize':
      return { protocolVersion: LEGACY.includes(params?.protocolVersion) ? params.protocolVersion : LEGACY[0], capabilities: { tools: {} }, serverInfo, instructions: INSTRUCTIONS };
    case 'ping':
      return {};
    case 'tools/list':
      return { ...cached, tools: TOOLS };
    case 'tools/call': {
      if (!Object.hasOwn(CALLS, params?.name)) throw new RpcError(-32602, `There is no tool called ${params?.name}.`);
      const abort = new AbortController();
      running.set(id!, abort);
      // Some clients, OpenCode 1 among them, give up after a minute without news.
      const progressToken = params._meta?.progressToken;
      let progress = 0;
      const report = () => send({ method: 'notifications/progress', params: { progressToken, progress: progress++, message: 'Measuring' } });
      const timer = progressToken === undefined ? undefined : setInterval(report, 15_000);
      if (timer) report();
      const result = turn.then(() => CALLS[params.name](params.arguments ?? {}, abort.signal));
      turn = result.catch(() => undefined);
      try {
        return { ...about, content: [{ type: 'text', text: await result }] };
      } catch (error) {
        return { ...about, isError: true, content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }] };
      } finally {
        clearInterval(timer);
        running.delete(id!);
      }
    }
    default:
      throw new RpcError(-32601, `Unknown method ${method}`);
  }
}

const send = (message: object) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);

const input = readline.createInterface({ input: process.stdin });
input.on('line', (line) => {
  if (!line.trim()) return;
  let message: Message;
  try {
    message = JSON.parse(line);
  } catch {
    send({ id: null, error: { code: -32700, message: 'This is not JSON.' } });
    return;
  }
  if (message.method === 'notifications/cancelled') {
    running.get(message.params?.requestId)?.abort();
    return;
  }
  if (message.id === undefined || !message.method) return;
  const { id } = message;
  answer(message).then((result) => send({ id, result }), (e) =>
    send({ id, error: e instanceof RpcError ? { code: e.code, message: e.message, data: e.data } : { code: -32603, message: String(e) } }));
});
input.on('close', () => {
  for (const abort of running.values()) abort.abort();
});
