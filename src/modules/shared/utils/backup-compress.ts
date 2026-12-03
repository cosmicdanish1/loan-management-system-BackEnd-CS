import * as fs from 'fs';
import * as zlib from 'zlib';
import { pipeline as pipelineCb, Writable } from 'stream';

/**
 * pipeline() as a promise. The ready-made 'stream/promises' version is not used on purpose: calling it changes how the
 * compiler types an unrelated file (ai-chat/knowledge.service.ts failed with "Property length does not exist on type never").
 */
export const pipe = (...streams: any[]): Promise<void> =>
  new Promise<void>((resolve, reject) => (pipelineCb as any)(...streams, (e?: Error | null) => (e ? reject(e) : resolve())));

/**
 * Backups are compressed with gzip: a SQL dump is text and shrinks about 5 to 10 times. The new files are named *.sql.gz
 * (admin service) or stay *.sql.safe with the gzip stream inside before encryption (Database Backup window). Old plain
 * files keep working: a file is only treated as compressed when it starts with the gzip magic bytes.
 * Set BACKUP_COMPRESS=false to go back to plain dumps.
 */
export const compressionOn = (): boolean => String(process.env.BACKUP_COMPRESS ?? 'true').trim().toLowerCase() !== 'false';

export const GZIP_MAGIC = [0x1f, 0x8b];

export const looksGzip = (head: Buffer): boolean => head.length >= 2 && head[0] === GZIP_MAGIC[0] && head[1] === GZIP_MAGIC[1];

export async function fileIsGzip(file: string): Promise<boolean> {
  const fh = await fs.promises.open(file, 'r');
  try {
    const b = Buffer.alloc(2);
    const { bytesRead } = await fh.read(b, 0, 2, 0);
    return bytesRead === 2 && looksGzip(b);
  } finally { await fh.close(); }
}

export async function gzipFile(src: string, dest: string, level = 6): Promise<void> {
  await pipe(fs.createReadStream(src), zlib.createGzip({ level }), fs.createWriteStream(dest));
}

export async function gunzipFile(src: string, dest: string): Promise<void> {
  await pipe(fs.createReadStream(src), zlib.createGunzip(), fs.createWriteStream(dest));
}

/** Streams the whole gzip file through the decompressor and throws if it is cut off or damaged (the CRC is checked). */
export async function gzipIsWhole(file: string): Promise<boolean> {
  try {
    await pipe(fs.createReadStream(file), zlib.createGunzip(), new Writable({ write(_c, _e, cb) { cb(); } }));
    return true;
  } catch { return false; }
}

/** The first `max` bytes of the decompressed text of a gzip file. */
export async function gzipHead(file: string, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let got = 0;
  const gunzip = zlib.createGunzip();
  const input = fs.createReadStream(file);
  return new Promise<Buffer>((resolve, reject) => {
    gunzip.on('data', (c: Buffer) => {
      chunks.push(c); got += c.length;
      if (got >= max) { input.destroy(); gunzip.destroy(); resolve(Buffer.concat(chunks).subarray(0, max)); }
    });
    gunzip.on('end', () => resolve(Buffer.concat(chunks).subarray(0, max)));
    gunzip.on('error', (e) => (got >= max ? undefined : reject(e)));
    input.on('error', (e) => (got >= max ? undefined : reject(e)));
    input.pipe(gunzip);
  });
}
