import { BadRequestException } from '@nestjs/common';
import * as fs from 'fs';

/**
 * ES-1113: multer only sees the content type the client SENT. After the file is on disk its first bytes must really be a
 * PNG / JPEG (and for KYC documents also a PDF); otherwise the file is deleted and the upload is refused with a 400.
 */
export type UploadKind = 'image' | 'document';

export function detectFileType(head: Buffer): 'png' | 'jpeg' | 'pdf' | null {
  if (head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';
  if (head.length >= 5 && head.subarray(0, 5).toString('latin1') === '%PDF-') return 'pdf';
  return null;
}

export function assertUploadedContent(file: { path?: string } | undefined, kind: UploadKind): void {
  if (!file?.path) throw new BadRequestException('No file was uploaded');
  let head = Buffer.alloc(0);
  try {
    const fd = fs.openSync(file.path, 'r');
    try {
      const buf = Buffer.alloc(16);
      const n = fs.readSync(fd, buf, 0, 16, 0);
      head = buf.subarray(0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    throw new BadRequestException('The uploaded file could not be read');
  }
  const type = detectFileType(head);
  const ok = kind === 'image' ? type === 'png' || type === 'jpeg' : type !== null;
  if (!ok) {
    try { fs.unlinkSync(file.path); } catch { /* already gone */ }
    throw new BadRequestException(kind === 'image'
      ? 'The file content is not a PNG or JPEG image'
      : 'The file content is not a PNG, JPEG or PDF');
  }
}
