const TMP = require('path').join(require('os').tmpdir(), `kova-import-${process.pid}-${Date.now()}`);
process.env.KOVA_AI_DIR = join0('kova');
function join0(x: string) { return require('path').join(TMP, x); }
import * as crypto from 'crypto';
import * as fs from 'fs';
import { join } from 'path';
import { BadRequestException, ConflictException } from '@nestjs/common';
import { KovaImportService, manifestPathOf } from '../../../src/modules/ai-chat/kova-import.service';

const cfg = (o: Record<string, string> = {}) => ({ get: (k: string) => o[k] }) as any;
const sha = (b: Buffer) => crypto.createHash('sha256').update(b).digest('hex');
const A = Buffer.from('model weights '.repeat(500));
const B = Buffer.from('{"template":"x"}');
const C = Buffer.from('{"config":1}');

class Svc extends KovaImportService {
  protected targetDir() { return join0('target'); }
}
const makeSource = (root: string, opts: { corrupt?: boolean; skipBlob?: boolean } = {}) => {
  const rel = manifestPathOf('qwen2.5:3b')!;
  fs.mkdirSync(join(root, 'blobs'), { recursive: true });
  fs.mkdirSync(join(root, ...rel, '..'), { recursive: true });
  const blobs: Array<[Buffer, string]> = [[A, 'application/vnd.ollama.image.model'], [B, 'application/vnd.ollama.image.template']];
  fs.writeFileSync(join(root, ...rel), JSON.stringify({ schemaVersion: 2, config: { digest: `sha256:${sha(C)}`, size: C.length }, layers: blobs.map(([b, t]) => ({ mediaType: t, digest: `sha256:${sha(b)}`, size: b.length })) }));
  fs.writeFileSync(join(root, 'blobs', `sha256-${sha(C)}`), C);
  fs.writeFileSync(join(root, 'blobs', `sha256-${sha(B)}`), B);
  if (!opts.skipBlob) fs.writeFileSync(join(root, 'blobs', `sha256-${sha(A)}`), opts.corrupt ? Buffer.from('damaged') : A);
};
const settle = async (svc: Svc) => { for (let i = 0; i < 100 && svc.job().state === 'running'; i++) await new Promise((r) => setTimeout(r, 20)); };

describe('Kova AI offline model import (ES-1187 phase 4)', () => {
  beforeEach(() => fs.rmSync(TMP, { recursive: true, force: true }));
  afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

  it('the manifest path comes from the approved model name only', () => {
    expect(manifestPathOf('qwen2.5:3b')).toEqual(['manifests', 'registry.ollama.ai', 'library', 'qwen2.5', '3b']);
    expect(manifestPathOf('../../etc:passwd')).toBeNull();
    expect(manifestPathOf('nonsense')).toBeNull();
  });

  it('checks a folder: finds the models folder inside a USB stick, and says what is wrong otherwise', () => {
    const svc = new Svc(cfg());
    expect(svc.scan('').problems[0]).toMatch(/Type the folder/);
    expect(svc.scan(join(TMP, 'nope')).problems[0]).toMatch(/not found/);
    fs.mkdirSync(join(TMP, 'empty'), { recursive: true });
    expect(svc.scan(join(TMP, 'empty')).problems[0]).toMatch(/does not hold qwen2.5:3b/);
    makeSource(join(TMP, 'usb', '.ollama', 'models'));
    const ok = svc.scan(`"${join(TMP, 'usb')}"`); // quotes from "copy as path" are tolerated
    expect(ok).toMatchObject({ ok: true, files: 3, problems: [] });
    expect(ok.totalBytes).toBe(A.length + B.length + C.length);
    makeSource(join(TMP, 'usb2'), { skipBlob: true });
    expect(svc.scan(join(TMP, 'usb2'))).toMatchObject({ ok: false });
    expect(svc.scan(join(TMP, 'usb2')).problems[0]).toMatch(/model file is missing/);
  });

  it('imports: copies the files, checks each checksum, writes the manifest last', async () => {
    makeSource(join(TMP, 'usb'));
    const svc = new Svc(cfg());
    expect((await svc.start('ann', join(TMP, 'usb'))).state).toBe('running');
    await settle(svc);
    expect(svc.job()).toMatchObject({ state: 'done', percent: 100, error: null, startedBy: 'ann' });
    const rel = manifestPathOf('qwen2.5:3b')!;
    expect(fs.existsSync(join(TMP, 'target', ...rel))).toBe(true);
    expect(fs.readFileSync(join(TMP, 'target', 'blobs', `sha256-${sha(A)}`))).toEqual(A);
    expect(fs.readdirSync(join(TMP, 'target', 'blobs')).some((f) => f.endsWith('.part'))).toBe(false);
  });

  it('a damaged file is refused: no manifest, no half file left behind', async () => {
    makeSource(join(TMP, 'usb'), { corrupt: true });
    const svc = new Svc(cfg());
    await svc.start('ann', join(TMP, 'usb'));
    await settle(svc);
    expect(svc.job().state).toBe('failed');
    expect(svc.job().error).toMatch(/does not match its checksum/);
    expect(fs.existsSync(join(TMP, 'target', ...manifestPathOf('qwen2.5:3b')!))).toBe(false);
    expect(fs.readdirSync(join(TMP, 'target', 'blobs')).filter((f) => f.includes(sha(A)))).toEqual([]);
  });

  it('refuses a bad folder, a second import at the same time; cancel with nothing running is an error', async () => {
    const svc = new Svc(cfg());
    await expect(svc.start('ann', join(TMP, 'nope'))).rejects.toBeInstanceOf(BadRequestException);
    expect(() => svc.cancel('ann')).toThrow(BadRequestException);
    makeSource(join(TMP, 'usb'));
    await svc.start('ann', join(TMP, 'usb'));
    await expect(svc.start('bob', join(TMP, 'usb'))).rejects.toBeInstanceOf(ConflictException);
    await settle(svc);
  });

  it('a manifest that points outside (a link or a made-up digest) is not accepted', () => {
    makeSource(join(TMP, 'usb'));
    const rel = manifestPathOf('qwen2.5:3b')!;
    fs.writeFileSync(join(TMP, 'usb', ...rel), JSON.stringify({ config: { digest: 'sha256:../../x' }, layers: [] }));
    expect(new Svc(cfg()).scan(join(TMP, 'usb')).ok).toBe(false);
  });
});
