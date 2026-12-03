import { MigrationInterface, QueryRunner } from 'typeorm';
import { SOCIETY_CALENDAR_DDL } from '../modules/society-calendar/society-calendar.schema';

// Society Calendar (ES-745): the society_events table. Safe to run twice.
export class SocietyCalendar1795305600000 implements MigrationInterface {
  name = 'SocietyCalendar1795305600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of SOCIETY_CALENDAR_DDL) await queryRunner.query(sql);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS "society_events"`);
  }
}
