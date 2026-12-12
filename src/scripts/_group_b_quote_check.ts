import 'dotenv/config';
import { DataSource } from 'typeorm';
import { LoanRepaymentService } from '../modules/loan/services-v2/loan-repayment.service';
import { LoanEligibilityService } from '../modules/loan/services-v2/loan-eligibility.service';
import { RdRulesService } from '../modules/rd/rd-rules.service';
import { RdBalanceEventsService } from '../modules/rd/services/rd-balance-events.service';

// READ ONLY: the Early Closure quote for the group B loans, to see the interest the app now works out. Writes nothing.
const ds = new DataSource({
    type: 'postgres', host: 'localhost', port: 5432, database: 'EMP_Espat_Society',
    username: 'postgres', password: process.env.DB_PASSWORD,
    entities: [__dirname + '/../**/*.entity{.ts,.js}'], synchronize: false, logging: false,
});
const CASES = (process.argv[2] || '').split(',').filter(Boolean);
async function main() {
    await ds.initialize();
    const rd = new RdRulesService(ds); const rb = new RdBalanceEventsService(ds, rd);
    const svc = new LoanRepaymentService(ds, new LoanEligibilityService(ds, rb, rd), rb);
    for (const c of CASES) {
        try {
            const q: any = await svc.calculateEarlyClosure(c, new Date(), 0, false);
            console.log(JSON.stringify({ case: c, outstanding: q.outstandingPrincipal, nrInterest: q.nrInterest, apInterest: q.apInterest, closureInterest: q.closureInterest, penal: q.penalInterest ?? q.penalInterestDue, monthlyInterestOnEmi: q.emiBreakdown?.monthlyInterestForEMI ?? q.monthlyInterestForEMI, futureInstallments: q.futureInstallmentCount }));
        } catch (e: any) { console.log(c, 'ERR', e.message); }
    }
    await ds.destroy();
}
main().catch(e => { console.error(e); process.exit(1); });
