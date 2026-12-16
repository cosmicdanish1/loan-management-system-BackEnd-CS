import { Injectable, NestMiddleware } from '@nestjs/common';

/**
 * ES-878: the app's tracking calls send camelCase (sessionId, deviceType ...) but the DTOs are snake_case and the global
 * ValidationPipe refuses unknown fields, so every tracking call was answered 400 and nothing was ever stored.
 * Top-level keys of an analytics POST body are converted to snake_case before validation. A key that already is
 * snake_case is left as sent, and an object / array value is not touched.
 */
export function toSnake(key: string): string {
    return key.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase();
}

@Injectable()
export class AnalyticsBodyMiddleware implements NestMiddleware {
    use(req: any, _res: any, next: () => void) {
        const body = req?.body;
        if (req?.method === 'POST' && body && typeof body === 'object' && !Array.isArray(body)) {
            const out: Record<string, any> = {};
            for (const [k, v] of Object.entries(body)) out[toSnake(k)] = v;
            req.body = out;
        }
        next();
    }
}
