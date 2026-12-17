import { HttpException, Logger } from '@nestjs/common';

/** Logs an error a service catches before re-throwing it. A handled client error (404, 400, 409 ... an HttpException
 *  below 500) is normal traffic: it is a warn without a stack, so error-DATE.log only holds real faults. */
export function logCaught(logger: Logger, message: string, error: unknown): void {
  const e = error as any;
  if (error instanceof HttpException && error.getStatus() < 500) {
    logger.warn(`${message}: ${e?.message ?? error}`);
  } else {
    logger.error(`${message}: ${e?.message ?? error}`, e?.stack);
  }
}
