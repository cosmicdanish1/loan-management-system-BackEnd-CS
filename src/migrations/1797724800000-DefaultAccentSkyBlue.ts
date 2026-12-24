import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * ES-668: the default accent colour is sky blue. A preferences row nobody ever customised still holds the old default (indigo),
 * and since the saved look is applied at sign-in it would turn the app indigo. Only rows that equal every old default are changed,
 * so a person who chose a look keeps it. Safe to run again.
 */
export class DefaultAccentSkyBlue1797724800000 implements MigrationInterface {
    name = 'DefaultAccentSkyBlue1797724800000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE user_preferences ALTER COLUMN "accentColor" SET DEFAULT '#0ea5e9'`);
        await queryRunner.query(`
            UPDATE user_preferences SET "accentColor" = '#0ea5e9'
             WHERE "accentColor" = '#6366f1' AND "fontScale" = 1 AND "density" = 1 AND "cornerRadius" = 8
               AND "fontFamily" = 'Inter' AND "interfaceMode" = 'light'`);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE user_preferences ALTER COLUMN "accentColor" SET DEFAULT '#6366f1'`);
    }
}
