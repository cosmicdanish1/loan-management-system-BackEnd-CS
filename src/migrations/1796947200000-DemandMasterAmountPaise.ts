import { MigrationInterface, QueryRunner } from 'typeorm';

// ES-833: demand_master.md1_amount was numeric(9,0), so a F.R.S.-2 figure with paise (25.50) was rounded to whole rupees and the
// posted amount differed from the payroll file. The part amounts (md, md1, md2..md5) are widened to numeric(18,2) when they
// still have no decimals. Only the column type changes; every stored value stays as it is. Running it twice does nothing new.
export class DemandMasterAmountPaise1796947200000 implements MigrationInterface {
    name = 'DemandMasterAmountPaise1796947200000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            DO $$
            DECLARE c text;
            BEGIN
                FOREACH c IN ARRAY ARRAY['md_amount','md1_amount','md2_amount','md3_amount','md4_amount','md5_amount'] LOOP
                    IF EXISTS (SELECT 1 FROM information_schema.columns
                                WHERE table_name = 'demand_master' AND column_name = c
                                  AND data_type = 'numeric' AND COALESCE(numeric_scale, 0) = 0) THEN
                        EXECUTE format('ALTER TABLE demand_master ALTER COLUMN %I TYPE numeric(18,2)', c);
                    END IF;
                END LOOP;
            END $$;
        `);
    }

    public async down(): Promise<void> { /* widening only, nothing to undo */ }
}
