import { MigrationInterface, QueryRunner } from 'typeorm';

// ES-901: member_master.mbno (and designation_master.designationcode) are declared as primary keys in the entities, but the
// live tables have no key, so a member number can be held by two rows and every lookup / join by mbno is ambiguous.
// This migration only does what is safe on any install:
//   1. an EXACT copy of a row (same member number and same name, PF no, office and wing) is reduced to one row (the first stored one);
//   2. when no member number is shared any more, a unique index is created.
// Two DIFFERENT people holding one member number is a data decision (who keeps the number?), so those rows are never changed here:
// the index is skipped and the numbers are listed in the migration log. Fix them with scripts/fix-member-master-duplicates.js,
// then run the migration again (it is safe to run twice).
export class MemberMasterUniqueMbno1797206400000 implements MigrationInterface {
    name = 'MemberMasterUniqueMbno1797206400000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            DO $$
            DECLARE shared int;
            BEGIN
                IF to_regclass('public.member_master') IS NOT NULL
                   AND NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'uq_member_master_mbno') THEN
                    DELETE FROM member_master t USING member_master d
                     WHERE t.mbno IS NOT DISTINCT FROM d.mbno
                       AND COALESCE(t.f_name, '') = COALESCE(d.f_name, '') AND COALESCE(t.m_name, '') = COALESCE(d.m_name, '')
                       AND COALESCE(t.l_name, '') = COALESCE(d.l_name, '') AND COALESCE(t.pfno::text, '') = COALESCE(d.pfno::text, '')
                       AND t.officeno IS NOT DISTINCT FROM d.officeno AND t.wingno::text IS NOT DISTINCT FROM d.wingno::text
                       AND t.ctid > d.ctid;
                    SELECT COUNT(*) INTO shared FROM (SELECT mbno FROM member_master GROUP BY mbno HAVING COUNT(*) > 1) x;
                    IF shared = 0 THEN
                        CREATE UNIQUE INDEX uq_member_master_mbno ON member_master (mbno);
                    ELSE
                        RAISE WARNING 'ES-901: % member number(s) are held by different people; uq_member_master_mbno NOT created. Run scripts/fix-member-master-duplicates.js and migrate again.', shared;
                    END IF;
                END IF;
            END $$;
        `);
        await queryRunner.query(`
            DO $$
            BEGIN
                IF to_regclass('public.designation_master') IS NOT NULL
                   AND EXISTS (SELECT 1 FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'designation_master' AND column_name = 'designationcode')
                   AND NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = 'uq_designation_master_code') THEN
                    DELETE FROM designation_master t USING designation_master d
                     WHERE t.designationcode IS NOT DISTINCT FROM d.designationcode AND t.ctid > d.ctid
                       AND to_jsonb(t) = to_jsonb(d);
                    IF NOT EXISTS (SELECT 1 FROM designation_master GROUP BY designationcode HAVING COUNT(*) > 1) THEN
                        CREATE UNIQUE INDEX uq_designation_master_code ON designation_master (designationcode);
                    ELSE
                        RAISE WARNING 'ES-901: designation codes are shared by different designations; uq_designation_master_code NOT created.';
                    END IF;
                END IF;
            END $$;
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS uq_member_master_mbno`);
        await queryRunner.query(`DROP INDEX IF EXISTS uq_designation_master_code`);
    }
}
