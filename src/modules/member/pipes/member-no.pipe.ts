import { ArgumentMetadata, BadRequestException, Injectable, PipeTransform } from '@nestjs/common';

/**
 * ES-926: a member number in a URL must be digits. Text such as "abc" used to reach the database and come back as the generic
 * "Database operation failed"; now it is a plain 400 that names the field. The value is passed on as the same string.
 */
@Injectable()
export class MemberNoPipe implements PipeTransform<string, string> {
    transform(value: string, metadata: ArgumentMetadata): string {
        const v = String(value ?? '').trim();
        if (!/^\d{1,12}$/.test(v)) {
            throw new BadRequestException(`${metadata?.data || 'memberNo'} must be a number`);
        }
        return v;
    }
}
