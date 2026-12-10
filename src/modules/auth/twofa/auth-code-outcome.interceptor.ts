import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable, catchError, from, mergeMap, throwError } from 'rxjs';
import { TwoFaService } from './twofa.service';

/**
 * ES-1050: after a request protected by an approver's authenticator code has run, the code's use is either confirmed
 * (audit "action_approved") or, when the action failed (closed day, reason too short, ...), handed back and audited as
 * "action_not_performed". Requests without a claim pass through untouched.
 */
@Injectable()
export class AuthCodeOutcomeInterceptor implements NestInterceptor {
  constructor(private readonly twofa: TwoFaService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const req = context.switchToHttp().getRequest();
    const claim = req?.authCodeClaim;
    if (!claim) return next.handle();
    return next.handle().pipe(
      mergeMap((value) => from(this.twofa.confirmClaim(claim).catch(() => undefined)).pipe(mergeMap(() => from([value])))),
      catchError((err) => from(this.twofa.releaseClaim(claim, err?.message ?? 'failed')).pipe(mergeMap(() => throwError(() => err)))),
    );
  }
}
