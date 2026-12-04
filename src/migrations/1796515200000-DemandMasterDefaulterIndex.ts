import { MigrationInterface, QueryRunner } from 'typeorm';

// The defaulter count of the health status ("members with an unpaid demand for a month before this one") scanned all
// ~336,000 demand_master rows (~300 ms) to find the few dozen that still have a balance. A partial index that holds
// only the rows with a balance left makes that read tiny. The predicate is written exactly as the query writes it, so
// Postgres can use it. Only an index is added: no data or query results change. Running it twice does nothing new.
export class DemandMasterDefaulterIndex1796515200000 implements MigrationInterface {
    name = 'DemandMasterDefaulterIndex1796515200000';

    public async up(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`
            CREATE INDEX IF NOT EXISTS idx_demand_master_open_balance
            ON demand_master (demand_for_year, demand_for_month, mbno)
            WHERE COALESCE(balance_for_month, 0) > 0
        `);
    }

    public async down(queryRunner: QueryRunner): Promise<void> {
        await queryRunner.query(`DROP INDEX IF EXISTS idx_demand_master_open_balance`);
    }
}
