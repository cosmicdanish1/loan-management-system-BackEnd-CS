# Legacy migration handbook (MS SQL to PostgreSQL): the complete context

Written 2026-12-12 from the whole working conversation, so that any person or any Claude session on any laptop can continue the
migration work without having been there. Read it top to bottom once; afterwards use the "Runbooks" (section 10) and the
"Open items" (section 13). Companion files in this folder: `MIGRATION_SOP.md` (commands), `PHASE2_ISSUES.md` (Phase 2 issue
register P2-001 to P2-004), `migration-v1.md` (the 3,400-line plan of record: every table, every decision, sections 1 to 47),
`tools/` (reusable scripts, section 12), `reports/` (logs and Excel files).

The agent that works from this file: `F:\company\main project\.claude\agents\migration-engineer.md` (section 14).

---

## 0. In one page

* **What:** the society's old program (SQL Server database `EMP_Espat_Society_dan`, instance `.\SQLEXPRESS`) is replaced by the new
  app (NestJS + TypeORM + PostgreSQL database `EMP_Espat_Society`). The migration copies the old data into the new database and
  rebuilds everything the new app needs that the old program never stored.
* **Two phases.** Phase 1 copies the old tables as they are (about 8,600 members, 1.5 million ledger rows). Phase 2 replays every old
  loan repayment through the new app's own repayment code so that the new loan screens (NR, Early Closure) show the same history.
* **Plus three small steps:** copy missing `fundsmaster` rows, derive the CD/RD, shares and FRS balances, flag what cannot be tied.
* **State on 2026-12-12 (test database):** Phase 1 and Phase 2 have run for all members (3,858 members replayed, 48 failed on
  Day-End closed days, since fixed in the script). The CD/RD, shares and FRS balances are derived. The open work is **interest of
  the open loans** (Jira ES-1064): of 2,273 members with an open loan, 740 are correct, 2 fixed, 11 + 285 + 572 + 665 are in groups B to E (section 9).
* **Goal:** a perfect migration; every member that cannot be migrated perfectly is flagged, first in the Excel tracker, later in the app.
* **User's standing rules** (section 11): all Postgres data is test data, no dry runs for member migrations in the test database,
  never touch users, business rules (`busrules`) or Modify Balance data (`fundsmaster`, `member_balances`) unless told, never touch the
  dividend windows, the user restarts the backend, the user commits from their own git chat.

---

## 1. Environment and access (nothing secret is written here)

| Thing | Where / how |
|---|---|
| Backend repo | `F:\company\main project\backend` (own git origin). Frontend repo `F:\company\main project\Frontend`. The root folder has no remote. |
| Postgres (target) | database `EMP_Espat_Society`, connection read from `backend/.env` (`DB_HOST`, `DB_PORT`, `DB_USERNAME`, `DB_PASSWORD`, `DB_DATABASE`). In Claude sessions also the MCP tool `mcp__postgres__query` (SELECT only; it sometimes fails to connect, then use `tools/pgq.js`). |
| Legacy MS SQL (source, READ ONLY) | `.\SQLEXPRESS`, database `EMP_Espat_Society_dan`, Windows login, `sqlcmd`. The database is restored from a backup by the user; right after a restore it is `RECOVERING` for a while and every migration fails until `ONLINE` (check with `tools/status.js`). |
| Node | `node` with `ts-node` (`transpile-only`) inside `backend/node_modules`. Run scripts from `backend/`. |
| Shell | The user's own terminal is **cmd.exe** (use `set NAME=value`), Claude's tools are PowerShell and Git Bash. Long jobs are started **detached** (`Start-Process node ... -WindowStyle Hidden`) because a plain background task is killed when the session is interrupted (this happened: exit code 143). |
| Jira | cloudId `a9c424b0-96cc-4c7d-9097-2b4dc2265462`, site `thekovain.atlassian.net`, project `ES` (development). Jira status flow: Done only if fixed AND tested; Testing if fixed but untested; In Progress if work remains; Pending for parked items. |
| Test data | Everything in the Postgres database is migrated test data. Deleting and re-migrating members is allowed (narrowly). |

New laptop checklist: clone `backend`, `npm install`, create `.env` with the Postgres values, restore the legacy SQL Server database
(name must be `EMP_Espat_Society_dan`), make sure `sqlcmd` works (`sqlcmd -S .\SQLEXPRESS -E -Q "select 1"`), restore or create the Postgres
database with the app schema (the backend creates and updates it), then run `node scripts/legacy-migration/tools/status.js`.

---

## 2. The idea in plain words (layman)

Imagine a shop that kept its customers in an old paper register. The owner buys a new computer system.

* **Phase 1 is photocopying.** Every page of the old register (member details, passbook entries, loan cards, monthly payroll lists)
  is copied as it is into the new system's drawers. Nothing is interpreted. After copying each batch of 300 customers the script
  counts the pages and compares a fingerprint, so a missing or changed page is noticed.
* **Phase 2 is replaying the passbook through the new cashier.** The new system does not trust copied balances. It takes every old
  repayment and feeds it, in date order, to the new cashier (the app's own repayment code). The cashier splits it into principal and
  interest, decides which loan it belongs to, notices when an old loan was merged into a new one (a "consolidation"), and builds the
  loan's instalment schedule. At the end the new loan cards say what a real cashier would have written.
* **The extra steps** fix things the old register never had: the new app wants a stored CD/RD balance, a monthly interest per loan,
  an "overdue" flag. The old register only had a pile of entries; balances were always worked out by adding them up.
* **Tie-out** is the shop owner's common sense: "this customer pays Rs 8,218 interest every month; the loan cards I just wrote add up
  to Rs 7,118; something is missing, mark the card instead of guessing."

---

## 3. The two databases: what the old data looks like

### 3.1 Old system (MS SQL) facts that matter
* **One ledger, no per-loan information.** Table `ledger` (about 1.57 million rows from Nov 2019): `CODE` is the head, `TRANS_TYPE` DR/CR,
  `MBNO` the member, `ACC_NO` is 0 for loan rows (the loan case is NOT stored), `RECEIPT_VCHR_NO`, `VCHR_TYPE`.
  Heads: `A1002` regular loan (RLN), `A1047` emergency loan (ALN), `I1002` loan interest (all loan types together), `L1001` share value,
  `L1002` FRS 1 (monthly deposit MD), `L1045` FRS 2 (MD1), `L1004` compulsory deposit CD (**RD and CD are one deposit**), `A1001` cash, `A1008` bank.
* **Voucher types:** `D` payroll demand receipt (one voucher for a whole month per member: principal per loan type, interest, MD, CD ...),
  `R` receipt, `P` payment (loan disbursal), `J` journal (moves money between heads or loan types), plus `G` (the new app's GL posting).
* **Loan rows** (`loan_master`, `loan_pending`, `loan_masterhistory`): `LOAN_AMT`, `NO_OF_INSTAL`, `INSTAL_AMT`, `Intt_Amount`, `OPENBALANCE`.
  These hold the terms of the original loan only. They are **stale** after a consolidation or re-agreement, and `BALANCE` equals `LOAN_AMT`
  forever (never updated). The real balance of a loan head is: opening balance + movement in the ledger.
  `Intt_Amount` is a monthly interest figure, equalised average: P x rate/12 x (n+1)/(2n); for some members the figure holds the COMBINED interest of several loans.
* **Payroll demand** (`demand_master`): per member and month the principal and interest per loan type (`RLN_installment_amount`, `RLN_interest`,
  `ALN_installment_amount`, ...). In practice **all interest of all loans sits in `RLN_interest`**; `ALN_interest` is empty. Sometimes the
  principal of a regular loan sits under the ALN column and a journal corrects it later the same day (the member 610032822 case).
* **Opening-balance loans:** loans that already existed at 31 Oct 2018 carry `PAYMENT_DATE` 2018-10-31; the ledger only starts 2019-11-01.
* **Interest is one amount per member per month** (ledger `I1002`, demand `RLN_interest`): never stored per loan.
* **Old triggers:** `Trg_InsertDemand` (copies deleted demand rows to `demand_masterdelete`), `Trg_LoanMaster` (copies the old loan row to `loan_masterhistory` on UPDATE).
* **Members:** `member_master` has `IsActive` Y/N (94 members are `N`, 11 blank); the new app's member search hides inactive members.
* The old database now holds data up to mid-November 2026.

### 3.2 The society's interest formula (verified on real members)
Monthly interest of ONE loan (equalised, average balance, with the slot delay):

    interest = P x (rate / 1200) x (n + 1 + 2 x interestDelay) / (2 x n)

P opening principal of the schedule in force, n number of instalments, `interestDelay` in months.
Slot rule (`determineLoanSlot`, `loan-rb-schedule.util.ts`): a loan applied for on the **25th to the 5th is slot 1**, every other day slot 2.
* Slot 2: interest delay 2, first-instalment delay 2.
* Slot 1 early month (1st to 5th): interest delay 1, first-instalment delay 1.
* Slot 1 late month (25th to month end): **interest delay 1, first-instalment delay 2** (the stored `delay_months` is 2!).
Example (member 610024111, emergency loan taken 28 May 2026, Rs 5,00,000 over 64): 500,000 x 0.01 x (64+3)/128 = **2,617**; using the stored delay 2 gives 2,695 (wrong).
Verified exactly: 610032822 (5,313), 610032830 (3,348), 610032718 (2,575 + 5,208 = 7,783 for two loans).
A member pays ONE interest amount for all his loans; the per-loan split is calculated.

### 3.3 The new database (what Phase 2 writes)
`loan_master` (amount, balance, instalments per loan), `loan_repayment_ledger` (every replayed repayment: principal, interest, penal, source),
`loan_schedule_versions` (one row per agreement: ORIGINATION or CONSOLIDATION, opening principal, monthly principal, **monthly_installment = principal + interest**,
instalment count, delay), `loan_rb_schedule`, `loan_payment_flags`, `legacy_replay_batch_log` (one row per member: done/failed, counts, flags),
`member_balances` (CD, shares, FRS, loan balances), `fundsmaster` (opening balances and monthly amounts).

---

## 4. Phase 1: copy the old tables (how it works)

**Scripts** (all in `backend/scripts/legacy-migration/`): `migrate-all-members.js` (all members, batches of 300), `migrate-single-member.js`
(one member, optional `--tables=a,b`), `migrate-member.js` (one command: Phase 1 + clear old Phase 2 output + Phase 2 for one member or a list),
`inspect.js` (connections and helpers). Every script is a dry run unless `--execute` is given (the user's rule: in the test database go straight to `--execute`).

**The 15 copied tables** (`COPY_TABLES` in `migrate-all-members.js`): `bank_cheq_master`, `demand_master`, `demand_masterdelete`, `frs`, `fundsmaster`,
`ledger`, `ledger_data`, `loan_balance_history`, `loan_master`, `loan_masterhistory`, `loan_pending`, `loan_product`, `member_balances`, `member_master`, `membercategory`.
Not member-scoped tables (head master, business rules, users, branches ...) are handled by whole-table steps in the plan (`migration-v1.md`); users and `busrules` are never overwritten.

**Algorithm (technical):**
1. Find every member id: `member_master` plus ids that appear only in a child table (8,603 ids).
2. Split into batches of 300 members; each batch is one Postgres transaction.
3. For each table and member: read the legacy rows through `sqlcmd` (read only), compare the current target row count with legacy. If the target has MORE rows
   than legacy (the live app wrote data), the member is skipped for that table and flagged; nothing is deleted "just in case".
4. Otherwise delete that member's rows in the target table and insert the legacy rows (insert chunks of 1,000).
5. Verify by row count AND a SHA-256 fingerprint of the rows read back; any difference rolls the batch back.
6. Progress is saved per batch (`reports/all-member-migration-progress.json`); `--resume` skips committed batches.
7. Execute mode takes a `pg_dump` first; on the test database that is switched off with `SKIP_BACKUP=1` (a backup is about 190 MB per run and filled the disk).

**Environment switches** (added in this work): `EXCLUDE_TABLES=fundsmaster,member_balances` drops tables from the run (used so the Modify Balance data stays untouched);
`MBNO_FILE=list.txt` limits a run to listed members; `EXCLUDE_MBNO_FILE` the opposite.

    // migrate-all-members.js: leave listed tables out of the run
    for (const name of String(process.env.EXCLUDE_TABLES || '').split(',').map(s => s.trim().toLowerCase()).filter(Boolean)) {
      const i = COPY_TABLES.findIndex(t => t.target.toLowerCase() === name);
      if (i >= 0) COPY_TABLES.splice(i, 1);
    }

**Layman example.** Member 610030904 has 367 ledger rows, 4 loan rows and 83 payroll rows in the old register. Phase 1 deletes whatever the new drawer holds
for him and copies exactly those rows; it counts 367 + 4 + 83 and compares fingerprints. If the new drawer already held an extra row the old register never had,
it leaves him alone and writes his number on the flag list.

---

## 5. Phase 2: replay the repayments (how it works)

**Entry point:** `node scripts/legacy-migration/run-phase2.js` starts `src/scripts/phase2/bulk_ledger_replay.ts` with `ts-node` (transpile-only).
It is DRY by default; a live run needs `DRY_RUN=false CONFIRM_LIVE_RUN=yes-i-mean-it`. `MBNO_FILE=list.txt` or `MBNO_FILTER=610031839,...` limits it.
A member already marked `done` in `legacy_replay_batch_log` is skipped, so clear that row (or use `migrate-member.js`) to redo a member. One transaction per member.

    // run-phase2.js (the whole wrapper)
    spawnSync(process.execPath, ['-r', 'ts-node/register/transpile-only', replayScript, ...process.argv.slice(2)], { cwd: backendDir, env: process.env, stdio: 'inherit' });

### 5.1 The stages inside `processMember` (so any issue can be pinned to one stage)
1. **Read** (through `sqlcmd`): the member's legacy `LOAN_MASTER` rows and the ledger entries of the loan heads (`A1002`, `A1047`) and the matching interest entries (`I1002`).
2. **Ledger attribution** (`buildAttribution` / `buildLedgerAttribution`): because the ledger does not say which loan an entry belongs to, this stage decides it.
   It finds the **opening principal of every loan** (ledger balance of the loan head on its disbursal day) and where one loan is **consolidated** into the next
   (`findConsolidationEvents`: a new disbursal that clears older loans; `findPvoucherConsolidations`: a payment voucher with closure interest).
   Journals that move principal between loan heads on a disbursal day are netted into the opening principal (`JOURNAL_TRANSFER_OUT_AT_DISBURSAL`, fix P2-001).
3. **Schedule versions** (`transitionWindows`, `selectFirstRecurringPrincipal` in `schedule-seed.util.ts`): for the loan's start and for every consolidation a version is built:
   opening principal, **monthly principal = the first principal amount that recurs in two different months**, number of instalments = opening / monthly principal,
   slot delay from the disbursal day, and the monthly interest. Loans that began before the ledger (31 Oct 2018) get the first due month from the payments on record (fix ES-552).
   If no recurring payment exists the legacy loan terms are used as a fallback and flagged INFO; if even those are unusable the flag `SCHEDULE_VERSION_NOT_BUILT` is raised.
4. **Replay**: every repayment, in date order, goes through the app's own `LoanRepaymentService.recordLoanRepayment` (principal and interest split, payroll-lag detection,
   allocation rule: demand money pays its own month's instalment, cash and surplus money pay the oldest unpaid instalment first). Interest-only vouchers (closure interest
   at a consolidation) are replayed as interest-only repayments. Mixed regular/emergency interest is split using the regular-loan-only vouchers nearest in time.
5. **Write**: `loan_master` (`loan_amt`, `balance`, `no_of_instal`, `instal_amt`), `loan_repayment_ledger`, `loan_schedule_versions`, `member_balances` loan columns.
6. **Reconcile**: `reconcileHeadToLedger` compares each loan head with the ledger (flags `LEDGER_MISMATCH_AFTER_REPLAY`, `LEDGER_OWES_NO_OPEN_CASE`),
   `reconcileMemberLoanBalanceSummary` makes the member's loan columns equal the sum of his loan balances.
7. **Tie-out of the interest (new, 2026-12-12)**: `tieScheduleInterestToPaid` (section 8).

### 5.2 Flags you will see (they are written to `legacy_replay_batch_log.flags`)
`INFO ... interest-only credit(s) ...` (informational), `INFO schedule from legacy loan terms ... please confirm the terms`, `Overpayment ... not applied to any loan`,
`Case N has invalid loan_amt (0) ... excluded` (an empty old row), `PAYROLL_LAG_ARMED`, `JOURNAL_TRANSFER_OUT_AT_DISBURSAL`, `SCHEDULE_VERSION_NOT_BUILT` (needs a look),
`LEDGER_MISMATCH_AFTER_REPLAY` / `LEDGER_OWES_NO_OPEN_CASE` (needs a look), and the new `INTEREST_*` flags (section 8).

### 5.3 The Day-End guard (important)
The app refuses to post on a closed day (ES-458) and, since ES-699, on any day before the first open working date (now 26 Aug 2026), i.e. **every old repayment**.
The replay therefore replaces `assertPostingDateOpen` in memory for its own process only (top of `bulk_ledger_replay.ts`):

    if (process.env.DRY_RUN === 'false' && process.env.CONFIRM_LIVE_RUN === 'yes-i-mean-it') {
        const postingDateModule = require('../../modules/shared/utils/posting-date');
        postingDateModule.assertPostingDateOpen = async () => undefined;   // the application itself is untouched
    }

For production the older rule still holds: run Phase 2 before the closed days are loaded (plan section 44.7, issue P2-004).

### 5.4 Layman example of Phase 2
Member 610032830 took a loan of Rs 6,50,000 (100 instalments) on 5 Nov 2024. Old register: a payment voucher on that day, then every month a payroll voucher with
principal 6,500 and some interest. Phase 2 starts with the opening principal 650,000, sees 6,500 recurring, concludes 100 instalments, then hands each month's payroll to the cashier.
The cashier writes "month 1: principal 6,500, interest ...". After the last month the card says balance 494,000, which equals what adding up the old ledger gives. If the card
and the ledger disagreed, the member would carry a flag.

---

## 6. The other migration steps

| Step | Script | What it does |
|---|---|---|
| Missing `fundsmaster` rows | `migrate-single-member.js <mbno> --tables=fundsmaster --execute` (done by `tools/run-all-members.js`) | Copies only legacy rows that do not exist in Postgres (49 were missing). Existing rows are never overwritten, so Modify Balance edits survive. |
| Derive balances | `derive-cd-balance.js [--execute]` | `compulsory_deposit` = `cdopbal` + net L1004 (CR minus DR); `shares` = `shareopbal` + net L1001; `frsbalance` = (`mdopbal` + net L1002) + (`md1_opbal` + net L1045). Creates missing `member_balances` rows in the minimal shape the app uses. Writes ONLY these three columns. Checks every member against an independent query, rolls back on any difference. Decisions Q37, Q38. The old snapshot in `member_balances` was a 2019 copy, right for about 900 of 7,265 members. |
| RD interest openings | `migrate-rd-from-cd.js` | NOT part of the run (owner: RD interest will be done when the RD module is worked on). Writes OPENING events into `rd_balance_events` and monthly amounts into `rd_member_config`. |
| Production runner | `runner/` (README, AMBIGUITIES.md) | The one-time go-live loader into an empty template database; never executed against Postgres yet; not for refreshes of the test database. |

---

## 7. RD and CD are one deposit (the finding and the app change, ES-563)

* Old system: no RD head; only `L1004` COMPULSORY DEPOSIT; `demand_master.RD_Amount` is 0 in all 334,033 rows; the RD tables are empty; `member_balances.RD_Amt` is the MONTHLY amount (equals `fundsmaster.cdamt` for 97%).
* New app problem: RD for loan eligibility, lien and withdrawal came from a second store (`rd_balance_events`, `rd_installment_ledger`) that nothing filled for migrated members, so every migrated member showed RD 0 and the full RD requirement was withheld from loan payouts.
* App fixes (backend, uncommitted when written): `RdBalanceEventsService.getTotalCurrentHoldings` returns `member_balances.compulsory_deposit` (negative counts as 0); `recordWithdrawal` lowers that same balance under the member lock and no longer fails when the timeline does not cover the amount; the Member Balance screens (`balance.service.ts`, `member-balance.service.ts`) no longer add `rd_amt`; new data-consistency check "RD / CD Balance Check"; the monthly payroll posting (`LedgerPostingService.postMemberDeposits`) credits each member's own heads like the old voucher (RD+CD to `L1004`, MD to `L1002`, share to `L1001`, one CR line per member, one DR per head with member 0) and raises the stored balances in the same transaction.
* Still open: loan principal/interest lines of the payroll posting remain lumps (`A1003`, `L1028`) with cash on `A1001`; the old system used per-member `A1002` / `A1047` / `I1002` and bank head `A1008`. RD interest and year-end still read the empty timeline (ES-581 handled the engine).

---

## 8. The interest problem and the tie-out (Jira ES-1064)

### 8.1 What the user saw
Member 610032822, regular loan #17077 (Rs 10,00,000, 80 instalments), Early Closure: NR interest, AP closure interest and closure interest all 0, penal interest Rs 1,04,063.
The closure code is correct for the schedule it is given: schedule v1 had `monthly_principal` 12,500 = `monthly_installment` 12,500, so interest per EMI = 0.

### 8.2 Root cause (MS SQL checked)
* The old loan rows hold stale terms (715,000 / 50 / 14,300 / 3,646.50); the real loan is 10,00,000 / 80 x 12,500 + interest 5,313 (715,000 disbursed plus 285,000 moved by journal J23589 from the emergency head on the same day).
* 14 Jun 2023: payroll voucher D00570 put the 12,500 principal under the emergency head; journal J24181 moved it to the regular head the same day. Phase 2 replayed the voucher as an ALN payment (17,813 incl. interest) and the journal as a principal-only RLN payment (12,500, interest 0).
* Phase 2 took the schedule interest from the first recurring-principal payment row only (`monthlyInterest: round2(firstCurrentPayment.interestAmount)`) which was 0.
* The old system stores interest per member, not per loan, so per-loan interest has to be rebuilt.

### 8.3 Scope found by read-only checks (all 2,273 members with an open loan, 12 Dec 2026)
| Group | Members | Meaning |
|---|---|---|
| A | 740 | loans' interest equals the interest paid: correct already |
| B | 11 | one open loan without interest, the rest of the paid interest belongs to it |
| C | 285 | loan interest differs from interest paid (C1 29-31 formula right; C4a 118 one loan, payroll interest equals paid; C4b 46-47 several loans; C4c 60-61 paid more than the loans can carry; C6 22 unexplained; C3 5 payroll collected another amount; C2 1 and C5 2 explained) |
| D | 572 | interest known, but nothing paid in 12 months, cannot be tested |
| E | 665 | interest unknown, nothing paid (mostly 733 old opening-balance loans with instalment 0 and no interest figure) |
815 open loans have no schedule at all (718 derive 0 interest from the loan row). Zero-interest schedules: 28 open loans / 31 versions (6 tie to the old loan row's combined interest, 3 to the formula, 9 not explained, 13 no payment evidence).

### 8.4 The tie-out rule (code, `bulk_ledger_replay.ts`, function `tieScheduleInterestToPaid`, called after each member)
1. For each open loan the interest is KNOWN when the schedule has interest above 0 (or, without a schedule, the legacy row's `Intt_Amount` is above 0, or the rate is 0).
2. `paid` = the latest amount credited to `I1002` (vouchers D or R) at least twice in the last 12 months.
3. If exactly one loan is unknown and `paid - known > 2`, the remainder `r` is the candidate. It is **applied** only if (a) `r` is within 30% of the formula for that loan and (b) `r` is not more than the interest on the loan's outstanding balance x 1.25.
   Applying means: `UPDATE loan_schedule_versions SET monthly_installment = monthly_principal + r` (or `loan_master.instal_amt` when no schedule exists).
4. Otherwise nothing is changed and a flag is written: `INTEREST_NOT_APPLIED` (candidate rejected), `INTEREST_UNKNOWN` (nothing to go on), `INTEREST_MISMATCH` (all loans known but they do not add up to the paid interest), `INTEREST_NEEDS_SPLIT` (two or more unknown loans). `INFO INTEREST_TIED` records an applied figure.

**Known weakness to fix next:** the function computes the formula with the STORED `delay_months`; for a loan taken on the 25th to month end the interest delay is 1 while the stored delay is 2 (see 3.2). Use `delay = (day >= 25 || day <= 5) ? 1 : 2` from the effective date (`tools/interest-group-c.js` already does this).

### 8.5 Group B result (11 members, run 12 Dec 2026)
Verified and applied (2): 610032718 loan 20400 interest 2,575 (closure interest now 40,694) and 610032830 loan 18840 interest 3,348 (closure interest 67,606).
Not applied, flagged (9): 30029233 (273 against formula 1,594), 610019981 (7,900 on a balance of 45,250), 610024111 (4,068 against 2,695), 610028194 (289 against 1,599), and 610030174, 610031018, 610031081, 940030243, 990042249 (the paid interest is more than the open loan can carry, the rest belongs to loans no longer open).

### 8.6 Worked example: member 610024111 (Santosh Kumar Choubey)
Open loans: regular #16003 (the schedule in force is the consolidation of 4 Apr 2024: Rs 8,57,426 over 60, principal 14,290; the 2022 date is only the original case start) and emergency #20609 (28 May 2026, Rs 5,00,000 over 64, principal 7,813).
Payroll interest since July 2026: Rs 8,218 (demand and ledger agree); before the new loan 7,190. Society formula: regular 857,426 x 1% x 63/120 = 4,501; emergency 2,617. Sum 7,118; payroll 8,218; **a constant Rs 1,100** that is also present in 2024 (6,076 against 7,176), so it does not belong to these two loans (a small other loan or a charge; to ask the society).
The migrated regular interest 4,150 equals the interest of the OLD 2022 schedule (800,000/80), so it was carried over wrongly. Pending the user's OK: regular 4,501, emergency 2,617, flag the 1,100.

---

## 9. Everything that went wrong or was found in this conversation, and what was done

Numbering is chronological inside each theme. Status: FIXED (in script or app), OPEN, DECIDED (user decision), NOT A BUG.

### 9.1 Migration planning (Nov 2026, `migration-v1.md`)
* Epic ES-515, task ES-516 (migration audit); one comment on ES-516 after each step. Table-by-table decisions (types A copy, B derive, C new app feature; principle P1: copy exactly unless a decision says otherwise); register of old-vs-new differences B1 to B37 in section 25; run sheet section 44; stored-procedure review section 45; production database is a template (Q76); section 46/47 corrections.
* Wrong statements I made and corrected: the voucher numbering rule (B20, corrected in section 35), the "plain" cash-book rule (superseded by 39.7), `_LEDGER_20072023` is a 2023 backup not a pre-2019 archive.
* User tables, business rules (`busrules`) and Modify Balance data (`fundsmaster`, `member_balances`) are NOT migrated in the live runs (user decision).

### 9.2 Live migration problems (member by member checks)
| # | Problem | Layer | Result |
|---|---|---|---|
| 1 | Member 610030621: NR shown from Dec 2020 on a loan that began before the ledger (opening loans carry date 2018-10-31) | Phase 2 | ES-552 FIXED: schedule boundary for loans before 2019-11-01 starts at the ledger start, first due month from the payments on record |
| 2 | Interest due 2,400 instead of 2,625 for a consolidation closure interest | Phase 2 | ES-553 FIXED: the whole interest-only credit goes to the loan type closed that day; the proportional RLN/ALN split only when no case closed that day |
| 3 | Excel (user's sheet) 35,000 against ledger 30,000 | OPEN | ES-554 |
| 4 | Legacy database RECOVERING after a restore made Phase 1/2 fail after my reset had cleared a member's replay output | operations | a detached waiter script migrated him once the database was ONLINE; rule: check `tools/status.js` first |
| 5 | `$env:` syntax failed (user is on cmd.exe), plain background tasks killed on interrupt, bash heredoc quoting failures | tooling | give `set NAME=value`; run long jobs detached with PowerShell `Start-Process`; write scripts with the file tool |
| 6 | Member 610031839 showed two emergency loans (#21249 and #19109) | Phase 2 not run | The all-members run had been killed (exit code 143) at member 610023737; members after that kept raw Phase 1 loan rows where `BALANCE` = `LOAN_AMT`. Fixed by resuming Phase 2. Among members Phase 2 had finished, 0 had two open loans of one type; among the rest 1,981 did. |
| 7 | 6 then 48 members failed Phase 2: "The day ... is already closed (Day-End has been done)" | app guard vs migration | Guard lifted for the replay process only (5.3). See ES-699, P2-004. |
| 8 | Member 610030904 not found in the app | NOT a migration bug | He is in Postgres with all data; he is `IsActive = N` in the old system and the member search lists only active members (`member-lookup.service.ts:50`). 94 members `N`, 11 blank. Options: set active, or let the search include inactive members. OPEN (user decision). |
| 9 | Early Closure showed average principal 45,000 (member 610029055 loan 16933) | by design | ES-522: inside the grace period the average uses the current outstanding principal; after the grace day (ALN 17) it uses the future principal opening. Closure date 18 Nov was after grace. |
| 10 | Undocumented mid-cycle re-agreement (member 610032365, loan 17847: EMI changed 3,750 to 5,719 principal and 1,594 to 1,750 interest from Jul 2025 while `loan_master` stayed 52,500/80/656) | legacy data | Detectable only as candidates from `demand_master` and the ledger (about 250 members: ALN 201 events / 169 members, RLN 117 / 82); Phase 2 builds schedule boundaries only at ORIGINATION and CONSOLIDATION, so it shows "old EMI still deducted N times" (45 members flagged). Idea: give Phase 2 a boundary at the first month of the new EMI for confirmed cases. OPEN. |
| 11 | Zero interest on the Early Closure of 610032822 | Phase 2 | ES-1064, section 8 |
| 12 | Phase 2 fix for the "interest paid larger than the loan can carry" (group B reject) | Phase 2 | tie-out rules in 8.4 |

### 9.3 CD / RD / balances (ES-563 and parts)
* RD shows 0 for migrated members: app fix (section 7) FIXED; ES-563 Done.
* `member_balances` held the 2019 snapshot: `derive-cd-balance.js` derives CD/RD, shares, FRS (FIXED; totals CD/RD Rs 24.61 crore, shares 4.24 crore, FRS 5.43 crore tie to the plan).
* Payroll posting did not credit members' deposits: FIXED (section 7).
* Verified members to show a client (tie to the old database to the rupee): 130028525, 130028858, 30030267 and the list in section 10.6.

### 9.4 The interest work (Dec 2026)
* Read-only analysis of all 2,273 open-loan members; groups A to E; Excel files; group B run; group C classification; the slot-delay correction (3.2); 610024111 worked example. See section 8.

### 9.5 Mistakes of mine worth remembering
* I first called group B "can go straight in"; only 2 of 11 passed the sanity checks. Always test an assumption on the whole group before promising.
* I used the stored `delay_months` as the interest delay; it is wrong for loans taken on the 25th to month end.
* The first "ledger balance equals legacy" check used a heuristic ("most frequent amount"); use the FIRST recurring amount after the schedule start or the latest repeated amount in the last 12 months, and say which.
* Never run two Phase 2 processes at once on the same members; kill the old one first (`status.js` shows running jobs).

---

## 10. Runbooks

### 10.1 First thing in any session
    node scripts/legacy-migration/tools/status.js

### 10.2 One member, everything (Phase 1, clear old replay output, Phase 2)
    node scripts/legacy-migration/migrate-member.js 610032830 --execute
Several members: `node scripts/legacy-migration/tools/run-members.js scripts/legacy-migration/reports/group-b-members.txt` (Phase 1 for the 13 member tables without `fundsmaster` and `member_balances`, clears their replay output, Phase 2).

### 10.3 All members (2 to 3 hours, detached)
    Start-Process -FilePath node -ArgumentList "scripts/legacy-migration/tools/run-all-members.js scripts/legacy-migration/reports/all-members-<date>.log" -WindowStyle Hidden
Watch with `node scripts/legacy-migration/live-progress.js` (one line per member DONE/FAILED) or `status.js`. Never start it while another migration job is running.

### 10.4 Resume Phase 2 only (finished members are skipped)
    set DRY_RUN=false& set CONFIRM_LIVE_RUN=yes-i-mean-it& node scripts/legacy-migration/run-phase2.js

### 10.5 Re-derive the balances
    node scripts/legacy-migration/derive-cd-balance.js            (read only)
    node scripts/legacy-migration/derive-cd-balance.js --execute

### 10.6 Members that are perfect (for a client demo)
    node scripts/legacy-migration/tools/perfect-members.js 10
Known good on 2026-11-20 (balances tie exactly): 130028525 V G Karandikar, 130028858 Dharamlal Kanwar, 30030267 Prabhu Das, 610029867 Raj Kumar, 610031603 Shiv Shankar Singh, 610027219 Nanak Ram Sahu, 610030050 Devinder Pal Singh, 990042269 S K Dey, 610024249 Shastri Yogesh, 610031390 B Dandasi, 610024741 Janak Ram Yadav, 610030868 Kanhaiya Z, 610028574 Suresh Z.
Members with real NR instalments that tie: 610024618 Manoj Kumar Singh (loan 19472, 2 NR), 130027829 Ravindra Z (loans 18062 and 20448, 2 NR each), 130029351 Shiv Kumar Yadav (loan 20043, 3 NR).
Interest verified: 610032718, 610032830, 610032822 (after the fix is applied).

### 10.7 Explain one member
    node scripts/legacy-migration/tools/member-explain.js 610024111
It prints the new app's loans, schedules, flags, interest credits and the old system's loan rows, payroll demand and ledger side by side.

### 10.8 The interest workflow (the work of ES-1064)
1. `node scripts/legacy-migration/tools/interest-classify.js` (read only, writes `reports/members-interest-check-<date>.xlsx`, groups A to E).
2. `node scripts/legacy-migration/tools/interest-group-c.js` (read only, refines group C, writes `reports/c-groupC.json`).
3. `node scripts/legacy-migration/tools/build-tracker.js` (writes `reports/migration-tracker-<date>.xlsx`: Summary, Manual check, Group B result, All members, Change log).
4. Re-run Phase 1 + Phase 2 for the members of the group that was decided (10.2) and check their flags with `member-explain.js`.
5. Update Jira (ES-1064 comment) and the tracker's Change log. Members that cannot be migrated perfectly stay on the "Manual check" sheet and carry an `INTEREST_*` flag (the later app flag).
6. Closure quote check (read only): `node -r ts-node/register/transpile-only src/scripts/_group_b_quote_check.ts 20400,18840` prints the Early Closure interest for loan cases.

---

## 11. The user's standing rules (decisions and preferences collected across the conversation)
* All Postgres data is test data; delete and re-migrate narrowly; no dry runs for member migrations in the test database ("we are in the test environment").
* Do NOT interfere with user data, business rules (`busrules`), Modify Balance data (`fundsmaster`, `member_balances`) unless told; the derive step and the missing-fundsmaster copy were explicitly asked for later.
* Never compare with or justify by the old program when judging the app's own logic; BUT for migration, the old data is the source of truth for balances and history.
* Judge issues as application problems (code + idempotent migration), not database patches; old formats must keep working 5 to 6 years.
* Reproduce every bug live before filing; every bug goes to Jira (active sprint); update an existing ticket when one exists, to keep the context in one place; status flow in section 1.
* Do not fix unrequested things; first inspect and give the root cause; change code only when asked (the interest tie-out and the Day-End lift were asked for).
* The dividend windows (report, warrant, paid) are off limits (Jira ES-23, 498, 383, 585 Pending).
* The user restarts the backend; Claude never kills the dev server. Commits and pushes only from the user's own git chat (agents `backend-release` and `frontend-release` exist for that).
* Reply in plain English; give an explanation, the numbers, and what the user must decide.
* RD and CD are the same deposit everywhere (UI shows CD/RD). RD interest is a later job (Jira ES-629 / ES-581 area).
* Members that cannot be migrated perfectly are flagged: first in the Excel tracker, later in the application.

---

## 12. Tools (`backend/scripts/legacy-migration/tools/`)
| File | Purpose |
|---|---|
| `pgq.js`, `ms.js` | Read helpers: `await q(sql, params)` for Postgres, `ms("SELECT ...")` for the old SQL Server (FOR JSON appended). |
| `status.js` | One-screen state: databases, Phase 2 progress, failures by reason, interest flags, Day-End date, running jobs, latest tracker summary. |
| `member-explain.js <mbno>` | Side-by-side explanation of one member. |
| `perfect-members.js [n]` | Members whose balances tie exactly to the old database. |
| `run-members.js <list file>` | Phase 1 + clear + Phase 2 for a list of members. |
| `run-all-members.js [log]` | The whole pipeline for all members, detached (section 10.3). |
| `interest-classify.js` | Groups A to E for all open-loan members, writes the Excel. |
| `interest-group-c.js` | Refines group C (C1 to C6). |
| `build-tracker.js` | Builds the tracker workbook. |
Other scripts in the folder: `derive-cd-balance.js`, `migrate-rd-from-cd.js`, `live-progress.js`, `reports/` (logs and Excel: `members-interest-check-*.xlsx`, `migration-tracker-*.xlsx`, `zero-interest-loans-2026-12-12-checked.xlsx`, `group-b-members.txt`, `Member_Migration_Status_2026-11-14.xlsx`, `Phase2_Issues_Register.xlsx`).

---

## 13. Open items (what to do next)
1. **Slot-delay fix in `tieScheduleInterestToPaid`** (interest delay 1 for the 25th to the 5th) and a re-run of group B/C checks.
2. **Group C:** build the fix for C1 (formula, verified) and C4a (payroll interest equals paid) after the society confirms 3 or 4 samples (30019263, 30023549, 30024413, 30028956); C4b split by formula and flagged.
3. **Group E (665)** and C4c/C6/C3 (88): the society must give original terms or confirm; until then flagged `INTEREST_UNKNOWN` / `INTEREST_MISMATCH`.
4. **Group D (572):** spot check a few.
5. **Member 610024111:** the user's OK to apply regular 4,501 and emergency 2,617; ask the society what the constant 1,100 is.
6. **Group B 9 flagged members:** manual check with the society.
7. **Regular loans with a wrong carried-over interest** (like 4,150 above): a general check that a CONSOLIDATION version's interest is not the previous version's.
8. **Inactive members hidden from search** (610030904 and 104 others): user decision.
9. **ES-554**, the undocumented re-agreements (10, section 9.2), the payroll loan lines (section 7), `bulk_ledger_replay_parallel.ts` (a separate copy not changed), loans dated Dec 2018 to Oct 2019, production prerequisites (the society's 11 busrules values, 3 duplicate member numbers, the template database, the runner's AMBIGUITIES.md).
10. After each step: commit is done by the user from their git chat; the backend restart is the user's.

---

## 14. Jira tickets (project ES) and what is in them
| Key | Title (short) | Status when last seen | Content |
|---|---|---|---|
| ES-515 | Migration epic | open | parent of the migration tickets |
| ES-516 | Migration audit: scripts, MS SQL readiness, scope, open questions | Pending | running log; one comment per step; 2026-12-12 comment links ES-1064 and the group B result |
| ES-552 | Phase 2: loans that began before the ledger get a phantom schedule start | Testing | fix in `transitionWindows` (LEDGER_START_DATE 2019-11-01, first due month from payments) |
| ES-553 | Phase 2: closure interest at a consolidation split onto the wrong loan type | Done | `closedTypesThatDay` / `candidateTypes` in the interest-only block |
| ES-554 | Excel 35,000 against ledger 30,000 | open | investigation |
| ES-522 | Early closure: checkbox for post-consolidation payroll principal, grace-period rule | In Progress | average principal uses current outstanding inside the grace period (see 9.2 item 9) |
| ES-563 | RD/CD is one deposit | Done | sections 7 and 9.3; comments 2026-11-19 |
| ES-581 | RD/CD year-end interest engine | Done | reads the ledger like the old system |
| ES-699 | Closed days before 14 Aug 2026 not protected (Day-End history not migrated) | Testing | caused the Phase 2 refusals; comment 2026-12-12 explains the lift in the replay |
| **ES-1064** | **Phase 2: schedules migrated with 0 interest** | To Do (new, 2026-12-12) | full root cause, scope A to E, formula, tie-out, group B result, group C classification (comments), Excel names, next steps |
Related tickets seen: ES-525 and ES-527 (Society Calculator, Method B closure estimate), ES-556 (early closure hold), ES-629 (RD/CD interest decision windows).

---

## 15. How to use the agent
In Claude Code, from `F:\company\main project`: ask for "the migration-engineer agent" (for example: "use migration-engineer: continue the migration, today's focus is group C"). The agent reads this file, runs `tools/status.js`, works the open items in section 13 for the focus you give, follows the rules of section 11, files or updates Jira (ES-1064 first, ES-516 for the running log), keeps the tracker workbook current and reports what is verified, what is flagged and what it needs from you.
