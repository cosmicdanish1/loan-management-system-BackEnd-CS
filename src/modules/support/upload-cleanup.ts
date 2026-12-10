import { BadRequestException, CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { promises as fs } from 'fs';
import { Observable, catchError, from, mergeMap, throwError } from 'rxjs';

/** ES-994: the first bytes of a real PNG / JPEG file. The client-declared mime type alone proves nothing. */
export function looksLikeImage(head: Buffer): boolean {
    const png = head.length >= 8 && head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const jpeg = head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff;
    return png || jpeg;
}

export async function removeFileQuietly(path?: string): Promise<void> {
    if (!path) return;
    try { await fs.unlink(path); } catch { /* already gone */ }
}

/** Reads the first bytes of an uploaded file; throws 400 (and deletes the file) when it is not a PNG or JPEG. */
export async function assertUploadIsImage(path?: string): Promise<void> {
    if (!path) return;
    const handle = await fs.open(path, 'r');
    try {
        const head = Buffer.alloc(8);
        const { bytesRead } = await handle.read(head, 0, 8, 0);
        if (!looksLikeImage(head.subarray(0, bytesRead))) {
            await handle.close();
            await removeFileQuietly(path);
            throw new BadRequestException('The screenshot is not a real PNG or JPEG image');
        }
    } finally {
        await handle.close().catch(() => undefined);
    }
}

/**
 * ES-994: multer saves the file before the body is validated. When validation (or anything else) then refuses the
 * request, the saved file is deleted so rejected submissions leave nothing behind. Must be listed AFTER FileInterceptor.
 */
@Injectable()
export class RemoveUploadOnErrorInterceptor implements NestInterceptor {
    intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
        const req = context.switchToHttp().getRequest();
        return next.handle().pipe(
            catchError((err) => from(removeFileQuietly(req?.file?.path)).pipe(mergeMap(() => throwError(() => err)))),
        );
    }
}
