import { MigrationInterface, QueryRunner } from 'typeorm';

// ES-902: demand_master accepted any year and month. A CHECK is added as NOT VALID: it is enforced for every new or changed row,
// and the rows already stored (2030, 2098 and so on) are left alone until they are cleaned with
// scripts/cleanup-future-demand-rows.js, after which `ALTER TABLE demand_master VALIDATE CONSTRAINT ck_demand_master_year_month` can be run.
// The upper year is fixed at 2100 here because a CHECK must be immutable; the import screen also refuses years beyond next year.
// Safe to run twice.
export class DemandMasterYearMonthCheck1797120000000 implements MigrationInterface {
    name = 'DemandMasterYearMonthCheck1797120000000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            DO $$
            BEGIN
                IF to_regclass('public.demand_master') IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'ck_demand_master_year_month') THEN
                    ALTER TABLE demand_master
                        ADD CONSTRAINT ck_demand_master_year_month
                        CHECK (demand_for_month BETWEEN 1 AND 12 AND demand_for_year BETWEEN 2000 AND 2100) NOT VALID;
                END IF;
            END $$;
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`ALTER TABLE IF EXISTS demand_master DROP CONSTRAINT IF EXISTS ck_demand_master_year_month`);
    }
}
