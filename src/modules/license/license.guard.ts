import { CanActivate, ExecutionContext, ForbiddenException, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { LicenseService } from './license.service';

export const SKIP_LICENSE_CHECK = 'skipLicenseCheck';
/** Routes that must stay reachable when the license is locked: license status / activation, health check. */
export const SkipLicenseCheck = () => SetMetadata(SKIP_LICENSE_CHECK, true);

/**
 * ES-914: the license is enforced here, on the server, for every API call. Until now only the frontend screen
 * (LicenseGate) stopped the app, so calling the API directly worked with an expired or missing license.
 * Active and grace are allowed. Not activated, expired past grace, wrong server and a set-back clock are refused.
 */
@Injectable()
export class LicenseGuard implements CanActivate {
  constructor(
    private readonly reflector: Reflector,
    private readonly license: LicenseService,
  ) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const skip = this.reflector.getAllAndOverride<boolean>(SKIP_LICENSE_CHECK, [context.getHandler(), context.getClass()]);
    if (skip) return true;

    const { allowed, response } = await this.license.evaluate();
    if (allowed) return true;

    throw new ForbiddenException({
      success: false,
      code: 'LICENSE_LOCKED',
      license_status: response.status,
      message: response.message,
    });
  }
}
