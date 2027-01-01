/** Profiles and benchmark results on disk, shared by the editor and the agent server. Knows nothing about VS Code. */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { BenchRecord, MeasureRecord, ProfileRecord, sameCode } from './measure';

/** The newest ones stay. Of the older ones, the last of each day does. */
const KEEP_ALL = 30, KEEP_DAYS = 90;

const sameProgram = (a: ProfileRecord, b: ProfileRecord) => a.entry === b.entry && JSON.stringify(a.args) === JSON.stringify(b.args);

/** One file per measurement, so two processes never write the same one. */
export class History {
  /** Files don't change once they're written. */
  private readonly cache = new Map<string, MeasureRecord | undefined>();

  constructor(readonly folder: string) {}

  add(record: MeasureRecord): void {
    fs.mkdirSync(this.folder, { recursive: true });
    const name = `${this.prefix(record.root)}${String(record.at).padStart(14, '0')}-${record.by}-${crypto.randomBytes(4).toString('hex')}.json.gz`;
    const temporary = path.join(this.folder, `.${name}`);
    fs.writeFileSync(temporary, gzipSync(JSON.stringify(record)), { mode: 0o600 });
    fs.renameSync(temporary, path.join(this.folder, name));
    this.cache.set(name, record);
    this.prune(record.root);
  }

  /** Newest first. */
  profiles(root: string): ProfileRecord[] {
    return this.list(root).filter((r) => r.kind === 'profile');
  }

  benches(root: string, name?: string): BenchRecord[] {
    return this.list(root).filter((r) => r.kind === 'bench').filter((r) => name === undefined || r.name === name);
  }

  /** The last profile of the same program with the same arguments, but other code. */
  before(record: ProfileRecord): ProfileRecord | undefined {
    return this.profiles(record.root).find((r) => r.at < record.at && sameProgram(r, record) && !sameCode(r, record));
  }

  /** The last profile of exactly the same thing. */
  same(record: ProfileRecord): ProfileRecord | undefined {
    return this.profiles(record.root).find((r) => r.at < record.at && sameProgram(r, record) && sameCode(r, record));
  }

  /** The last profile of the same program with the same arguments. */
  latest(record: ProfileRecord): ProfileRecord {
    return this.profiles(record.root).find((r) => sameProgram(r, record)) ?? record;
  }

  read(name: string): MeasureRecord | undefined {
    if (!this.cache.has(name)) {
      let record: MeasureRecord | undefined;
      try {
        record = JSON.parse(gunzipSync(fs.readFileSync(path.join(this.folder, name))).toString('utf8'));
      } catch {
        // Damaged, or removed by another window.
      }
      this.cache.set(name, record?.version === 1 ? record : undefined);
    }
    return this.cache.get(name);
  }

  private prefix(root: string): string {
    return `${crypto.createHash('sha256').update(root).digest('hex').slice(0, 16)}-`;
  }

  private names(root: string): string[] {
    const prefix = this.prefix(root);
    try {
      return fs.readdirSync(this.folder).filter((f) => f.startsWith(prefix) && f.endsWith('.json.gz')).sort().reverse();
    } catch {
      return [];
    }
  }

  private list(root: string): MeasureRecord[] {
    return this.names(root).flatMap((n) => this.read(n) ?? []);
  }

  private prune(root: string): void {
    const seen = new Map<string, number>(), days = new Set<string>();
    const oldest = Date.now() - KEEP_DAYS * 86_400_000;
    for (const name of this.names(root)) {
      const r = this.read(name);
      if (r) {
        const what = r.kind === 'bench' ? `bench ${r.name}` : `profile ${JSON.stringify([r.entry, r.args])}`;
        const n = (seen.get(what) ?? 0) + 1, day = `${what} ${new Date(r.at).toDateString()}`;
        seen.set(what, n);
        if (n <= KEEP_ALL || (r.at > oldest && !days.has(day))) {
          if (n > KEEP_ALL) days.add(day);
          continue;
        }
      }
      fs.rmSync(path.join(this.folder, name), { force: true });
      this.cache.delete(name);
    }
  }
}
