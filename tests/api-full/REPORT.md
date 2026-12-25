# Full API test, 25 December 2026

Backend built from the working tree at about 14:40 IST, run on port 3011 against copies of
`EMP_Espat_Society` and `EMP_Analytics_DB`. The real databases and the server on port 3001 were not used.
The backend code changed on disk during the run, so later changes are not covered.

## Coverage

727 routes. Every route was called without a login and with a fake token. Read and write routes were then
called with a dedicated test administrator, a second officer (maker/checker) and a clerk.

| Result | Routes |
|---|---|
| A successful call was seen | 591 |
| Only a refusal was seen (no such record, switched off, or a business rule) | 127 |
| Success path not proven (member app routes that need the in-app code, and loan payments) | 5 |
| Never really run (local AI download/start, software update install) | 4 |

One line per route: `results/routes.csv`. "Worked" means a success status, not that every figure was checked.
Figures were checked for ledger balance on loan disbursement, journal and early closure, for the loan balance,
and for one member's compulsory deposit.

## What held up

- No business route answers without a login. The public ones are sign-in, health, licence, client logs,
  guest support and member-app sign-in.
- The clerk got 403 on member data and administration. Clerk writes that succeeded were their own preferences,
  notifications and chat history.
- Loan application to early closure, maker/checker vouchers, user management, two-factor sign-in, the member
  app (another member's loan and staff routes are refused), backup and restore.

## Bugs (Jira, ES Sprint 1)

| Ticket | Priority | Problem |
|---|---|---|
| ES-1298 | High | Mobile Control Center Security Audit never loads (`limit`/`offset` rejected) |
| ES-1299 | Medium | New financial year: 1 April refused, 31 March accepted (one-day overlap) |
| ES-1300 | Medium | Year-end member balances skip `R`/`P` ledger rows (API-raised vouchers only) |
| ES-1301 | Medium | Yearly fund posting and dividend credit run past 5 minutes; another posting hit a deadlock 500 |
| ES-1302 | Low | Five routes answer 500 on wrong-type input |
| ES-1303 | Low | Report schedule API answers 201 for a failure |
| ES-1304 | Low | Two 22 August fixes are gone |
| ES-1305 | Low | Small message and data issues |

Already filed earlier and seen again: ES-1097 (FD interest posting 500).

## For the owner to decide

- A clerk can read server diagnostics and the data-consistency report (counts, no member records). Intended?

## Not covered

- The desktop screens themselves (this was an API test), the staff phone app's encrypted port, real SMS,
  WhatsApp, email, Telegram and Jira delivery, a local AI model, installing a software update.
- Load and concurrency testing.
