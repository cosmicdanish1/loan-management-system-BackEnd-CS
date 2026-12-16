import * as fs from 'fs';
import { Transform, TransformCallback } from 'stream';
import { pipeline } from 'stream/promises';

/**
 * ES-1032: a plain dump made with --clean --if-exists starts with
 *   ALTER TABLE IF EXISTS ONLY public.service_log_transactions DROP CONSTRAINT IF EXISTS service_log_transactions_pkey;
 * service_log is a partitioned table and service_log_<name> are its partitions; the primary key of a partition is inherited
 * from the parent, and PostgreSQL refuses to drop it ("cannot drop inherited constraint"). With ON_ERROR_STOP and a single
 * transaction that one line made every restore of the app's own backup fail. The DROP TABLE that follows removes the
 * partition and its constraint anyway, so the line is not needed. This works on the bytes (a dump may not be UTF-8) and
 * leaves every other line exactly as it is, so backups made before this fix restore too.
 */
const INHERITED_DROP = /^ALTER TABLE (?:IF EXISTS )?ONLY public\.service_log_\w+ DROP CONSTRAINT (?:IF EXISTS )?\w+;\r?$/;

/** True for a dump line that drops a constraint a partition inherits from service_log. */
export function isInheritedConstraintDrop(line: string): boolean {
  return INHERITED_DROP.test(line);
}

/** Streams the dump line by line; returns how many lines were left out. */
export class InheritedDropFilter extends Transform {
  removed = 0;
  private rest: Buffer = Buffer.alloc(0);

  private keep(line: Buffer): boolean {
    // cheap first test on the bytes so the 99.99% of lines (COPY data) are never turned into strings
    if (line.length < 40 || line[0] !== 0x41 /* A */ || line[1] !== 0x4c /* L */) return true;
    if (line.length > 400) return true;
    return !isInheritedConstraintDrop(line.toString('latin1'));
  }

  override _transform(chunk: Buffer, _enc: BufferEncoding, cb: TransformCallback): void {
    let data = this.rest.length ? Buffer.concat([this.rest, chunk]) : chunk;
    let start = 0;
    let nl: number;
    const out: Buffer[] = [];
    while ((nl = data.indexOf(0x0a, start)) !== -1) {
      const line = data.subarray(start, nl);
      if (this.keep(line)) out.push(data.subarray(start, nl + 1)); else this.removed++;
      start = nl + 1;
    }
    this.rest = Buffer.from(data.subarray(start)); // copy: the chunk may be reused
    cb(null, out.length ? Buffer.concat(out) : undefined);
  }

  override _flush(cb: TransformCallback): void {
    if (this.rest.length) {
      if (this.keep(this.rest)) this.push(this.rest); else this.removed++;
    }
    cb();
  }
}

/** Writes a copy of a plain dump without the lines above. Returns how many lines were left out. */
export async function writeRestorableCopy(inputPath: string, outputPath: string): Promise<number> {
  const filter = new InheritedDropFilter();
  await pipeline(fs.createReadStream(inputPath), filter, fs.createWriteStream(outputPath));
  return filter.removed;
}
