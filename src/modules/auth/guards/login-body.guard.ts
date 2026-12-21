import { BadRequestException, CanActivate, ExecutionContext, Injectable } from '@nestjs/common';

/**
 * ES-1017: POST /auth/login is protected by the passport 'local' guard, and guards run BEFORE the global ValidationPipe,
 * so the DTO's @IsString never saw the body (an object or a number as username answered 401). This guard runs first and
 * answers a plain 400 when username or password is not text.
 */
@Injectable()
export class LoginBodyGuard implements CanActivate {
  canActivate(context: ExecutionContext): boolean {
    const body = context.switchToHttp().getRequest()?.body;
    for (const field of ['username', 'password']) {
      const v = body?.[field];
      if (v !== undefined && v !== null && typeof v !== 'string') {
        throw new BadRequestException(`${field} must be a string`);
      }
    }
    return true;
  }
}
