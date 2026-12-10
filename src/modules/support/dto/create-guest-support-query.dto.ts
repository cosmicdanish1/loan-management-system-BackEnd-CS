import { IsIn, IsOptional, IsString, Matches, MaxLength, MinLength } from 'class-validator';
import { SUPPORT_PRIORITIES } from './create-support-query.dto';

/** What the person was trying to do when they got stuck (the login page, the license screens, a dead server). */
export const GUEST_SITUATIONS = ['CANNOT_LOGIN', 'FORGOT_PASSWORD', 'LICENSE', 'SERVER_UNREACHABLE', 'APP_WILL_NOT_OPEN', 'OTHER'] as const;

/**
 * A support request raised BEFORE login (or while the license is locked / the server is half-dead).
 * Nobody is signed in, so the person says who they are; the request is marked as a guest request.
 * No screenshot on purpose: this endpoint is open, so it takes text only.
 */
export class CreateGuestSupportQueryDto {
    /** Made on the PC; makes a re-send after a lost answer or a queued retry safe (same ref = same ticket). */
    @IsString()
    @Matches(/^[A-Za-z0-9-]{8,64}$/, { message: 'clientRef must be 8-64 letters, digits or dashes' })
    clientRef: string;

    @IsString()
    @MinLength(2)
    @MaxLength(100)
    reporterName: string;

    /** Phone number or e-mail where the support team can reach them. */
    @IsString()
    @MinLength(5)
    @MaxLength(100)
    contact: string;

    @IsOptional()
    @IsString()
    @MaxLength(120)
    society?: string;

    @IsIn(GUEST_SITUATIONS as unknown as string[])
    situation: (typeof GUEST_SITUATIONS)[number];

    @IsString()
    @MinLength(5)
    @MaxLength(200)
    subject: string;

    @IsString()
    @MinLength(10)
    @MaxLength(2000)
    description: string;

    @IsOptional()
    @IsIn(SUPPORT_PRIORITIES as unknown as string[])
    priority?: (typeof SUPPORT_PRIORITIES)[number];

    @IsOptional()
    @IsString()
    @MaxLength(50)
    appVersion?: string;

    /** OS / screen and what the app itself knew (license state, server id, whether the server answered). */
    @IsOptional()
    @IsString()
    @MaxLength(1000)
    clientInfo?: string;

    /** When the person pressed Submit on the PC (ISO), so a ticket that waited in the queue shows the real time. */
    @IsOptional()
    @IsString()
    @MaxLength(40)
    raisedAt?: string;
}
