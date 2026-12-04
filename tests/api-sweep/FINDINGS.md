# API sweep findings (running list)

## Batch 1 / 1b (GET endpoints, 2026-12-04) — 352 GETs, 0 server errors (5xx)

### Real defects
1. GET /utilities/search/global and /utilities/search/transactions always return 400 "Database operation failed", even with valid input.
   Likely cause (unconfirmed): utility/services/search.service.ts queries the Member/Transaction/LoanAccount entities, which may map to the old demo tables, not member_master/transactions data.
2. GET /deposits/member/{memberNo} -> "Member not found" for member 610000040 (member exists: GET /members/610000040 = 200). Check which table it reads.
3. GET /members/{id}/signature and GET /admin/members/{memberNo} say "Member not found" for an existing member number; /members/{id} accepts the same value. Inconsistent meaning of the id parameter.

### Documentation gaps
- 14 GET endpoints have NO query parameters in Swagger but reject/need them: /cashbook/report, /daybook/report, /daybook/report/sb, /consolidation/report, /member-ledger/{report,detail-report,detail-columnar,validate-member,member-context}, /reports/{member-balance-range,adhoc-reports,financial-summary,recovery-details,share-certificate,loan-contributions-register,account-closing}, /mobile/auth/activation-request/status. Needs @ApiQuery or DTO decorators.
- Swagger does not say which value a param takes (e.g. photo type, balance accountType only supports 'loan', member-status category: ready|retired-rd|upcoming, dividend rate fixed at 10%).

### Slowest GETs: health/diagnostics 6.8s, health/status 6.1s, data-consistency/check 4.8s, reports/member-loan-detail 2.2s, reports/balance-sheet 1.3s.

## Batch 2 (243 write endpoints; 71 risky ones skipped: day-end, backup/restore, system-update, data-correction, financial-year, 2FA admin, close/import/apply/reset)
Probes: A no token, B low-rights (Danish), C admin + empty body {}. Path ids = 1.

- A (no token): 238 x 401; 5 public as intended (license/activate, client-logs, mobile activation x3), all validate input. No accidental public write endpoints.
- C (admin, empty body): 141 x 400, 38 x 404, 44 x 2xx, 3 x 500.

### Real defects
1. HTTP 500 on empty body: POST /utilities/fd-interest/post, /utilities/fd-receipt, /utilities/fd-rd-sb/entry (missing DTO validation). FD is on hold, so report only.
2. POST /transactions/reverse/{voucherNo} reversed real journal voucher "1" (Rs 500) with an EMPTY body: no reason required (voucher_reversal_audit id 3, reason NULL, by apitest_admin). Reversal should require a reason. SIDE EFFECT OF THIS TEST: voucher 1 is now reversed (audit snapshot kept).
3. POST /transactions/ledger-posting/post with {} returns HTTP 201 with data.success=false (error reported as success status).
4. Same pattern: POST /deposits/calculate-interest {} returns 201 "completed successfully" with no input; PUT/DELETE /admin/config/system/{id}, DELETE /admin/cast-categories/{id}, DELETE /society-calendar/{id} returned 200 for id=1 (these deleted/changed records with id 1: config, cast category, calendar entry — test data).
5. Empty-body PATCH /admin/offices/{id}, /admin/wings/{id}, /admin/cast-categories/{id}, PUT /admin/config/system/{id} return 200 (accepts empty update).

### Authorization to review (low-rights level-9 user got 2xx)
POST /notifications/trigger-emi-check, /notifications/trigger-maturity-check, /notifications/send-one/{id}, /reports/schedule, /reports/schedule/execute, /utilities/health/alerts/{alertId}/resolve, /loans/early-closure/quote/{caseNo}, /loans/reagreement/quote, plus the /reports/* POST report endpoints, /ai-chat*, /notification-centre/*, /onboarding/*, PATCH /utilities/preferences, POST /auth/heartbeat. Most are probably meant for every user; trigger-* and schedule/execute look like admin actions.

### Documentation gaps
- Many write endpoints have no documented request body (e.g. /admin/day-end/initialize, /admin/financial-year/create, /admin/backup/schedule, /transactions/demand-generation/import-*, /loans/reagreement/apply, /system-update/apply). ~70 of 314 write endpoints.
- Slowest writes: /utilities/head-master/rebuild-tree 1.9s, /ai-chat/knowledge/reload 1.7s.

## Batch 3: happy-path write suites (tests/qa 03,04,06-12,15,16,18,19,20,24,25,29; 2026-12-04, admin apitest_admin)
Totals: 17 suites, 445 passed / 33 failed. Per-suite logs: happy-logs/*.log (log lines truncated at 200 chars).
Clean: 03 loan-calc 30/30, 04 user-lifecycle 25/25, 07 voucher 30/30, 11 cd-journal-batch 32/32, 18 support 13/13.
Not run properly: 29-journal-transfer (script logs in as AdminDanish: "login failed"; needs QA_USER env support) and 08-savings/10-loan-closure/12-masters stop early after the first failure.

### Failures that look like REAL defects (reproduced by the suite live; each needs a manual repro before Jira)
- LF-11 loan application with application date 2099 is ACCEPTED (case created).
- UT-47 balance transfer with an invalid date returns 201 and posts 2 ledger rows.
- UT-49 valid balance transfer of 100: expected 1 DR + 1 CR, got extra rows (check).
- UT-23 head L1004 balance via API 70,683,513.19 vs ledger net -70,689,555.19 (difference 6,042.00).
- DM-22/23/24 demand import: same file twice / two parallel imports do not guard against duplicates; DM-24 demand serial numbers not unique (dmnd_srno 0 used 334,078 times).
- DM-08/09 demand generate: repeating same month returns 409 (fine) but rows = 2 where the suite expects 1.
- NT-31 75 PENDING notification messages have an empty recipient; NT-35 duplicate identical PENDING messages for the same member.
- RA-2 reagreement quote with empty body returns 200 instead of 400; RA-7 / SU-1 unknown re-agreement log / surety case do not return 404.

### Failures that look like stale test expectations or missing setup (check before calling them bugs)
- SB-01, UT-02: Saving Bank is switched off (403) on this server.
- UT-14: "current financial year" API says yearcode 2 (2027-28) while today (2026-12-04) is in yearcode 1.
- UT-15: Deposit/Loan slabs and Demand print order are empty (no legacy data migrated).
- RD-18/19/21/30: test member 990042412 has no RD balance (setup issue), MS-11 wing create 400, UT-32 head create 400, NO-1 dashboard-notice create 400 (body drifted), RL-00 role users 0/11 created, CL-02 voucher has no loan line, DM-05/20/21 import expectations.

## Jira (project ES, label api-sweep, filed 2026-12-04)
Reproduced by hand: ES-760 (utilities search 400), ES-761 (member lookup inconsistency), ES-762 (reverse without reason), ES-763 (201 on empty body), ES-764 (empty update/delete), ES-765 (low-rights admin triggers), ES-766 (Swagger gaps, task).
From suites, needs manual repro: ES-767 (demand import duplicates), ES-768 (date validation), ES-769 (notifications), ES-770 (head balance).
Already tracked, not refiled: ES-478 (FD write endpoint validation, Pending).

## Triage of suite findings (2026-12-04)
- ES-768 CONFIRMED: loan application accepts date 2099 and garbage "xx"; balance transfer with date "xx" posts. UT-49 not a bug.
- ES-770 NOT A BUG: suite counted only trans_type 'CR' as credit; ledger also uses 'R'. Netted correctly the head balance matches.
- ES-769 PARTLY CONFIRMED (74 PENDING SMS with empty recipient; same pending text queued 8-10x, dedupeKey NULL).
- ES-767 NOT A BUG: re-run on fresh period 2033: no duplicates on repeat/parallel import or generate. Earlier suite failures = leftovers from earlier runs in 2031. DM-08/DM-20/DM-24 are test expectations / legacy data.
- Lesson: tests/qa suites write to fixed future periods; run them with a new year each time (16-demand-fresh.js does this for 2033).

## Triage of remaining Batch 3 failures (2026-12-04)
Stale test bodies, NOT bugs (suites edited): wing state must be '1'/'0' (12-masters), dashboard notice needs type info|warning|success (24-extra-modules), head code max 5 chars (19-utilities). After the edits: 12-masters 14/15 (MS-15 office create body still stale), 24-extra-modules 98/101.
Design / minor, not filed: RA-2 reagreement quote with {} returns 200 with valid:false and a field error list (a validation report, not a 4xx); RA-7 log of an unknown re-agreement returns 200 []; SU-1 surety of an unknown case returns 200 null. Consider 404 for the last two if the UI relies on it.
Environment: SB-01/UT-02 Saving Bank is switched off on this server (403); UT-14 "current financial year" follows the Day-End working date (users also get date_of_creation = working date by design, e.g. 2026-08-24); UT-15 slab/print-order tables are empty (not migrated).
Setup: 15-rd needs an RD balance on its test member; 29-journal-transfer hard-codes AdminDanish (set QA_USER support); 08-savings and 10-loan-closure abort after their first failed check.
Cleanup: deleted own test user QA_ROLE_x_1 (id 74).

## Batch 4 (71 risky endpoints; 2026-12-04) - backup taken first: backend/backups/backup_2026-12-04T12-19-06-376Z.sql.gz
- Probe A (no token): all tested = 401. Probe B (Danish): 403 except passbook-reset, reagreement/apply, demand import-preview (400) and reset-mpin (404).
- Probe C (admin, empty body): date-policy lock, report-head-order/reset, backup schedule/run-now, /backup/cleanup, /backup/create executed; data-correction/* refuse without confirmation text (good).
- CRITICAL ES-771: pl-year-end-process {} CLOSED financial year 1 (yearend.closed_at set). Reopened by setting closed_at=NULL. transfer-entries {} archived balances with yearcode NULL; deleted the junk NULL rows (yearend_head 1063, yearend_member 125822). /utilities/financial-year/transfer-entries {} -> 500.
- ES-772: other empty-body actions + low-rights users passing auth on privileged endpoints.
- HELD (not executed): backup restore, backup delete, system-update upload/download/apply/pending, financial-year close-year and delete, rd close-all, day-end initiate/initialize/working-date delete, 2fa admin reset/unlock, mobile reset-mpin. auth/login/refresh/logout + 2fa self-service are covered by tests/qa/02-auth.
- After the last calls the backend on port 3001 stopped answering (no listener). Cause not determined (log ends normally); not restarted by me.

## Batch 5 performance (2026-12-04) -> Jira ES-773 (filed)
285 GETs x5 runs: only 13 >500ms, 8 >1s. Slowest: health/diagnostics 6.1s, health/status 4.8s, data-consistency/check 4.8s, balance/member/{id} 3.5s, balance/member/{id}/realtime 3.4s, reports/member-loan-detail 2.2s.
Load (20 parallel x3): the three health/consistency endpoints timed out on all 60 calls each (60s); the rest slowed 5-15x (e.g. member-loan-detail 17s p50, print-voucher/list/by-date 15s). Server recovered (health 0.2s after).

## Documentation update (2026-12-04)
New src/config/swagger-enricher.ts (used by scripts/generate-openapi.ts and main.ts): adds query params / request bodies Swagger could not see (from class-validator DTOs; fields inferred from controller code for untyped bodies; free-form note otherwise) and appends "Test-sweep note" lines (ES-760/762/768/771/772/773 behaviours). Result: 28 operations gained query params, 107 gained request bodies; write endpoints without a body 147 -> 50 (mostly real no-body actions). openapi.json / Postman / API_REFERENCE.md / DOCX / PDF (361 pages, 666 endpoints) regenerated. main.ts change takes effect on the next backend restart (live /api/docs).

## Batch 4b: held endpoints (2026-12-04) - fresh backup first: backups/backup_2026-12-04T12-57-07-987Z.sql.gz
- 2FA admin reset / unlock / reset-loan on test user 72: work (200) with the admin token only, no password or approver code asked. Unknown user -> 400 "User not found"; non-numeric id -> 400. Worth a security review (resetting another user's 2FA needs no re-authentication).
- Mobile: reset-mpin and activation-code return the new code to staff (by design); unlock on an unlocked member 400; unknown member 404; sign-out-all 200.
- Backup: delete/restore with unknown name 404, restore {} 400. Code review: file names must match a strict regex and stay inside the backup folder (ES-426), so path traversal is closed. Real restore NOT executed (would replace the whole database).
- System update: dev server cannot self-update ("not running in production mode"); apply 400; remote download 400 (no token); upload of a non-release file 400; upload with no file 400; delete pending 200 (nothing to discard). Real apply NOT executed.
- Financial year: create overlap 400; start>end 400; 1-month year and a 1-year gap accepted (ES filed, Low); close-year unknown 404; close then delete -> refused; delete with archived entries needs force. Throwaway years 3 and 4 created and removed.
- RD close-all on a non-existent year: 201 with all members failed (same Low ticket).
- Day-end: initialize/working-date delete refused (already initialised / already completed once). initiate with processDate 2099 ran a REAL day-end for the current working date (process 15, working date moved ahead ~1 day) -> Jira Medium ticket. A day-end run is irreversible without restoring the backup.

## Jira + Excel (2026-12-04, end of sweep)
Added ES-777 (2FA admin reset/unlock needs no re-auth, High) and ES-778 (unknown records answer 200, Low). All real findings ES-760..765, 768, 769, 771..778 are In Progress; ES-767 and ES-770 are not bugs (suggest close); ES-478 stays Pending (FD on hold).
Excel report: backend/docs/api-audit/API_Test_Report_2026-12-04.xlsx (built by tests/api-sweep/build-excel.js; 666 rows + Summary, Slowest APIs, Issues by endpoint, Jira tickets, By module).
