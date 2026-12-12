import { MigrationInterface, QueryRunner } from 'typeorm';

// ES-782: some members hold a wing NAME (e.g. 'BHILAI') in member_master.wingno instead of the wing code.
// Each such row is changed to the code of the one wing with that exact name. Names that match no wing or
// more than one wing are left alone. Running it twice does nothing new.
export class MemberWingNameToCode1796860800000 implements MigrationInterface {
    name = 'MemberWingNameToCode1796860800000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            UPDATE member_master m
               SET wingno = w.wingno
              FROM (SELECT upper(trim(wname)) AS nm, min(wingno) AS wingno
                      FROM wingmast WHERE wname IS NOT NULL
                     GROUP BY upper(trim(wname)) HAVING count(*) = 1) w
             WHERE upper(trim(m.wingno)) = w.nm
               AND NOT EXISTS (SELECT 1 FROM wingmast x WHERE x.wingno::text = m.wingno::text)
        `);
    }

    public async down(): Promise<void> { /* data correction, nothing to undo */ }
}
