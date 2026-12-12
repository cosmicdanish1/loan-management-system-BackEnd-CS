# What to share, and what is NOT in this folder

This folder (`backend/scripts/legacy-migration/`) is committed in the backend git repository, but the migration also depends on files outside it.
Share the **whole backend repository** (or give the friend access to it), not this folder alone: the tools and scripts find the backend root
through `../../..` and use its `node_modules`, `.env` and the application code.

## Outside this folder but part of the migration (all inside the backend repo, already committed)
| Path | What it is |
|---|---|
| `src/scripts/phase2/bulk_ledger_replay.ts` | The Phase 2 loan replay itself (includes the interest tie-out and the Day-End lift) |
| `src/scripts/phase2/schedule-seed.util.ts`, `manual-corrections.ts`, `replay-receipt.util.ts` | Helpers of the replay |
| `src/scripts/phase2/bulk_ledger_replay_parallel.ts` | A separate parallel copy (not changed in this work) |
| `src/scripts/_group_b_quote_check.ts`, `src/scripts/_nr_members_demo.ts` | Read-only Early Closure / NR checks used by the tools |
| `src/modules/loan/services-v2/loan-repayment.service.ts` and friends | The app's own repayment code that Phase 2 calls |
| `src/modules/rd/`, `src/modules/utility/services/balance.service.ts`, `src/modules/member/services-v2/member-balance.service.ts`, `src/modules/transaction/services-v2/ledger-posting.service.ts`, `src/modules/utility/services/data-consistency.service.ts` | The RD = CD app changes (Jira ES-563) |

## Outside the backend repo (not shared by git)
| Item | Where | How to share |
|---|---|---|
| Claude agent `migration-engineer` | `F:\company\main project\.claude\agents\migration-engineer.md` (the root folder has no git remote) | A copy is in `agent/migration-engineer.md` in this folder. Copy it to `<project root>\.claude\agents\`. |
| Pointer in the project `CLAUDE.md` | `F:\company\main project\CLAUDE.md` | Add the "Legacy migration" section (see the handbook, section 15). |
| `.env` (database passwords) | `backend/.env` | Never share. The friend creates their own. |
| `node_modules` | `backend/node_modules` | `npm install` |
| The old SQL Server database `EMP_Espat_Society_dan` | `.\SQLEXPRESS` | A backup file, shared separately and only with people allowed to see the society's data. |
| The Postgres database `EMP_Espat_Society` | local Postgres | A dump, same condition. |
| `reports/` (381 MB) | `scripts/legacy-migration/reports/` | Ignored by git on purpose: logs and Excel files hold real member numbers, names and amounts. Do not send them outside the team. |

## Personal data warning
The handbook, the tools' examples and `PHASE2_ISSUES.md` mention real member numbers and a few member names (demo and example members). The
databases are the society's real member data. Share outside the society only after removing them, or share only with people the society allows.

## Friend's start (after cloning the backend repo)
1. `cd backend; npm install`, create `.env`, restore both databases.
2. `node scripts/legacy-migration/tools/status.js`
3. Read `scripts/legacy-migration/MIGRATION_HANDBOOK.md` (sections 0 to 5 first, then 10 and 13).
