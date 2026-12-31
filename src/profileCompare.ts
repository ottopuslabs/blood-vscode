/** What changed between two profiles of one program. Knows nothing about VS Code. */

export interface HotLine { fn_name: string; file: string; line: number; samples: number; self_pct: number }
/** Time is an estimate: the share of the samples, times how long the program ran. */
export interface Cost { ms: number; samples: number }
export interface Change { before: number; after: number }
export interface Run {
  wallMs: number;
  /** The time of one sample. */
  sampleMs: number;
  /** By absolute file, then by 1-based line. */
  lines: Map<string, Map<number, Cost>>;
  functions: Map<string, Cost>;
  /** The package's own files as they were, by absolute path. */
  sources: Map<string, string>;
}
export interface Comparison {
  lines: Map<string, Map<number, Change>>;
  /** Biggest change first. */
  functions: { name: string; change: Change }[];
}

export function toRun(hot: HotLine[], totalSamples: number, wallMs: number, sources: Map<string, string>, absolute: (file: string) => string): Run {
  const run: Run = { wallMs, sampleMs: wallMs / Math.max(1, totalSamples), lines: new Map(), functions: new Map(), sources };
  const add = <K>(map: Map<K, Cost>, key: K, samples: number) => {
    const cost = map.get(key) ?? { ms: 0, samples: 0 };
    cost.samples += samples;
    cost.ms = cost.samples * run.sampleMs;
    map.set(key, cost);
  };
  for (const l of hot) {
    add(run.functions, l.fn_name, l.samples);
    if (!l.line || !l.file) continue;
    const file = absolute(l.file);
    if (!run.lines.has(file)) run.lines.set(file, new Map());
    add(run.lines.get(file)!, l.line, l.samples);
  }
  return run;
}

export function sameSources(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([file, text]) => b.get(file) === text);
}

/**
 * A change worth showing. A count of n samples is off by about the square root of n, so a few samples more or less
 * mean nothing, and neither does a small change in speed: the computer is never equally busy twice.
 */
function change(before: Cost | undefined, after: Cost | undefined, a: Run, b: Run): Change | undefined {
  const was = before?.ms ?? 0, is = after?.ms ?? 0;
  const noise = Math.hypot(Math.sqrt(Math.max(1, before?.samples ?? 0)) * a.sampleMs, Math.sqrt(Math.max(1, after?.samples ?? 0)) * b.sampleMs);
  const by = Math.abs(is - was);
  return by > 3 * noise && by >= 0.1 * Math.max(was, is) ? { before: was, after: is } : undefined;
}

export function compare(before: Run, after: Run): Comparison {
  const out: Comparison = { lines: new Map(), functions: [] };
  for (const file of new Set([...before.lines.keys(), ...after.lines.keys()])) {
    const old = before.lines.get(file), now = after.lines.get(file);
    const a = before.sources.get(file), b = after.sources.get(file);
    const cameFrom = a === undefined || b === undefined || a === b ? undefined : matchLines(a, b);
    const changes = new Map<number, Change>();
    // Without both texts, such as in the standard library, a line is itself.
    const pairs = cameFrom ?? new Map([...old?.keys() ?? [], ...now?.keys() ?? []].map((l) => [l, l]));
    for (const [line, from] of pairs) {
      const c = change(old?.get(from), now?.get(line), before, after);
      if (c) changes.set(line, c);
    }
    if (changes.size) out.lines.set(file, changes);
  }
  for (const name of new Set([...before.functions.keys(), ...after.functions.keys()])) {
    const c = change(before.functions.get(name), after.functions.get(name), before, after);
    if (c) out.functions.push({ name, change: c });
  }
  out.functions.sort((x, y) => Math.abs(y.change.after - y.change.before) - Math.abs(x.change.after - x.change.before));
  return out;
}

/** Which old line each new line was, both 1-based. New lines aren't in it. */
export function matchLines(before: string, after: string): Map<number, number> {
  // Moving code into a block only changes its indentation.
  const a = before.split('\n').map((l) => l.trim()), b = after.split('\n').map((l) => l.trim());
  const out = new Map<number, number>();
  let start = 0, endA = a.length, endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) out.set(++start, start);
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) out.set(endB--, endA--);
  const rows = endA - start, columns = endB - start;
  // An edit this large is a rewrite, and comparing every pair of lines would take too long.
  if (rows * columns > 4_000_000) return out;
  const width = columns + 1;
  const common = new Uint32Array((rows + 1) * width);
  for (let i = rows - 1; i >= 0; i--) {
    for (let j = columns - 1; j >= 0; j--) {
      common[i * width + j] = a[start + i] === b[start + j]
        ? common[(i + 1) * width + j + 1] + 1
        : Math.max(common[(i + 1) * width + j], common[i * width + j + 1]);
    }
  }
  // Between two kept lines, as many old lines as new ones means they were edited in place.
  let i = 0, j = 0, gapA = 0, gapB = 0;
  const closeGap = () => {
    if (i - gapA === j - gapB) for (let k = 0; k < i - gapA; k++) out.set(start + gapB + k + 1, start + gapA + k + 1);
  };
  while (i < rows && j < columns) {
    if (a[start + i] === b[start + j]) {
      closeGap();
      out.set(start + j + 1, start + i + 1);
      gapA = ++i;
      gapB = ++j;
    } else if (common[(i + 1) * width + j] >= common[i * width + j + 1]) i++;
    else j++;
  }
  i = rows;
  j = columns;
  closeGap();
  return out;
}
