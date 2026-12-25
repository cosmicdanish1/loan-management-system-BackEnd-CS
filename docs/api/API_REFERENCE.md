# Kova - LMS API — API Reference

Version 1.0. Auto-generated from Swagger metadata — do not edit by hand; run `npm run openapi:generate`.

- **Server root:** `http://<server-ip>:3001` — every path below already includes the `/api/v1` prefix.
- **Auth:** `Authorization: Bearer <accessToken>` (from `POST /auth/login`).
- **Total endpoints:** 793 across 80 groups.

## Groups

- [admin](#admin) (6)
- [Admin - Cast Categories](#admin-cast-categories) (5)
- [Admin - Designations](#admin-designations) (5)
- [Admin - Member Balances](#admin-member-balances) (2)
- [Admin - Member Funds (Migration)](#admin-member-funds-migration-) (4)
- [Admin - Member Management](#admin-member-management) (2)
- [Admin - Office Master](#admin-office-master) (5)
- [Admin - Passbook Templates](#admin-passbook-templates) (6)
- [Admin - SB Account](#admin-sb-account) (6)
- [Admin - Wing Master](#admin-wing-master) (5)
- [Administration](#administration) (8)
- [AI Chat](#ai-chat) (47)
- [Alert Settings](#alert-settings) (7)
- [analytics](#analytics) (17)
- [Application](#application) (2)
- [Authentication](#authentication) (10)
- [Backup & Restore](#backup-restore) (8)
- [cashbook](#cashbook) (5)
- [Client Logs](#client-logs) (1)
- [Compulsory Deposit Transactions](#compulsory-deposit-transactions) (5)
- [consolidation](#consolidation) (1)
- [Dashboard Notices](#dashboard-notices) (6)
- [Dashboard Summary](#dashboard-summary) (2)
- [Database Backup](#database-backup) (6)
- [Day-End Processing](#day-end-processing) (17)
- [daybook](#daybook) (5)
- [Deposits](#deposits) (19)
- [Dividend - Calculation](#dividend-calculation) (4)
- [Dividend - Credit](#dividend-credit) (2)
- [Dividend - Share Monthly Balance](#dividend-share-monthly-balance) (3)
- [Easter eggs](#easter-eggs) (2)
- [Financial Year Management](#financial-year-management) (9)
- [general-ledger](#general-ledger) (2)
- [Group Insurance](#group-insurance) (4)
- [Interest Management](#interest-management) (8)
- [jotting-report](#jotting-report) (4)
- [Journal Transfer Transactions](#journal-transfer-transactions) (1)
- [license](#license) (3)
- [Loan Re-agreement](#loan-re-agreement) (12)
- [Loans](#loans) (44)
- [Log Policy](#log-policy) (5)
- [Member Balance Transfer](#member-balance-transfer) (2)
- [Member Status](#member-status) (6)
- [member-ledger](#member-ledger) (6)
- [Members](#members) (29)
- [Mobile](#mobile) (3)
- [Mobile auth](#mobile-auth) (12)
- [Mobile Control Center](#mobile-control-center) (55)
- [Mobile member data](#mobile-member-data) (30)
- [Notification Centre](#notification-centre) (6)
- [Notifications](#notifications) (11)
- [Onboarding](#onboarding) (15)
- [print-voucher](#print-voucher) (6)
- [RD - Balance Events](#rd-balance-events) (3)
- [RD - Counter Repayment](#rd-counter-repayment) (3)
- [RD - Financial Year Closing](#rd-financial-year-closing) (11)
- [RD - Interest Calculation](#rd-interest-calculation) (1)
- [RD - Member Config](#rd-member-config) (3)
- [RD - Payment Pattern Eligibility](#rd-payment-pattern-eligibility) (1)
- [Report Head Order](#report-head-order) (3)
- [Reports](#reports) (54)
- [Reports - Demand List](#reports-demand-list) (1)
- [Role Management](#role-management) (5)
- [Search](#search) (2)
- [Society Calculator](#society-calculator) (3)
- [Society Calendar](#society-calendar) (8)
- [Staff app](#staff-app) (18)
- [Staff App](#staff-app) (2)
- [Staff Phones](#staff-phones) (11)
- [Support Queries](#support-queries) (6)
- [Support Queries (before login)](#support-queries-before-login-) (1)
- [System Configuration](#system-configuration) (20)
- [System Update](#system-update) (7)
- [Transaction - Demand Generation](#transaction-demand-generation) (3)
- [Transaction - Ledger Posting](#transaction-ledger-posting) (2)
- [Transaction - Short Recovery](#transaction-short-recovery) (2)
- [Transactions](#transactions) (8)
- [Two-factor authentication](#two-factor-authentication) (28)
- [User Management](#user-management) (18)
- [Utilities](#utilities) (73)

## admin

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/certificate-templates` | _no description_ |
| `POST` | `/api/v1/admin/certificate-templates` | _no description_ |
| `DELETE` | `/api/v1/admin/certificate-templates/{id}` | _no description_ |
| `GET` | `/api/v1/admin/certificate-templates/{id}` | _no description_ |
| `PUT` | `/api/v1/admin/certificate-templates/{id}` | _no description_ |
| `GET` | `/api/v1/admin/certificate-templates/default` | _no description_ |

## Admin - Cast Categories

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/cast-categories` | Get all caste categories |
| `POST` | `/api/v1/admin/cast-categories` | Create a new caste category |
| `DELETE` | `/api/v1/admin/cast-categories/{id}` | Delete a caste category |
| `GET` | `/api/v1/admin/cast-categories/{id}` | Get a caste category by ID |
| `PATCH` | `/api/v1/admin/cast-categories/{id}` | Update a caste category |

## Admin - Designations

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/designations` | Get all designations |
| `POST` | `/api/v1/admin/designations` | Create a new designation |
| `DELETE` | `/api/v1/admin/designations/{code}` | Delete a designation |
| `GET` | `/api/v1/admin/designations/{code}` | Get a designation by code |
| `PATCH` | `/api/v1/admin/designations/{code}` | Update a designation |

## Admin - Member Balances

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/member-balances/{memberNo}` | Get member balance by Member No |
| `PATCH` | `/api/v1/admin/member-balances/{memberNo}` | Update member balance |

## Admin - Member Funds (Migration)

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/member-funds/{memberNo}` | Get member detailed balances |
| `PATCH` | `/api/v1/admin/member-funds/{memberNo}` | Update member detailed balances |
| `GET` | `/api/v1/admin/member-funds/list` | Get ordered list of all member numbers in fundsmaster for navigation |
| `GET` | `/api/v1/admin/member-funds/wings` | Get wings that have members in fundsmaster |

## Admin - Member Management

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/members/{memberNo}` | Get member details by ID |
| `POST` | `/api/v1/admin/members/transfer` | Transfer member to a new office |

## Admin - Office Master

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/offices` | Get all offices |
| `POST` | `/api/v1/admin/offices` | Create a new office |
| `DELETE` | `/api/v1/admin/offices/{id}` | Delete an office |
| `GET` | `/api/v1/admin/offices/{id}` | Get an office by ID |
| `PATCH` | `/api/v1/admin/offices/{id}` | Update an office |

## Admin - Passbook Templates

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/passbook-templates` | Get all passbook templates |
| `POST` | `/api/v1/admin/passbook-templates` | Create a new passbook template |
| `DELETE` | `/api/v1/admin/passbook-templates/{id}` | Delete a passbook template |
| `GET` | `/api/v1/admin/passbook-templates/{id}` | Get passbook template by ID |
| `PUT` | `/api/v1/admin/passbook-templates/{id}` | Update an existing passbook template |
| `GET` | `/api/v1/admin/passbook-templates/default` | Get default passbook template by account type |

## Admin - SB Account

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/sb-accounts` | Get all SB Accounts |
| `POST` | `/api/v1/admin/sb-accounts` | Create a new SB Account |
| `DELETE` | `/api/v1/admin/sb-accounts/{id}` | Delete an SB Account |
| `GET` | `/api/v1/admin/sb-accounts/{id}` | Get an SB Account by ID |
| `PATCH` | `/api/v1/admin/sb-accounts/{id}` | Update an SB Account |
| `GET` | `/api/v1/admin/sb-accounts/next-number` | Get next auto-generated SB account number (MAX + 1) |

## Admin - Wing Master

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/wings` | Get all wings |
| `POST` | `/api/v1/admin/wings` | Create a new wing |
| `DELETE` | `/api/v1/admin/wings/{id}` | Delete a wing |
| `GET` | `/api/v1/admin/wings/{id}` | Get a wing by ID |
| `PATCH` | `/api/v1/admin/wings/{id}` | Update a wing |

## Administration

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/dashboard` | Get admin dashboard data |
| `GET` | `/api/v1/admin/deposit-loan-slabs` | Get all deposit/loan slabs |
| `POST` | `/api/v1/admin/deposit-loan-slabs` | Create new deposit/loan slab |
| `DELETE` | `/api/v1/admin/deposit-loan-slabs/{id}` | Delete deposit/loan slab |
| `GET` | `/api/v1/admin/deposit-loan-slabs/{id}` | Get deposit/loan slab by ID |
| `PATCH` | `/api/v1/admin/deposit-loan-slabs/{id}` | Update deposit/loan slab |
| `GET` | `/api/v1/admin/saakh-score/{mbno}` | Calculate Saakh Score (member financial health index 0-10) for a member |
| `GET` | `/api/v1/admin/system-info` | Get system information |

## AI Chat

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/ai-chat` | Chat with AI assistant |
| `POST` | `/api/v1/ai-chat/feedback` | Rate an assistant answer: value 1 = helpful, -1 = not helpful |
| `GET` | `/api/v1/ai-chat/health` | Provider setup and 24-hour numbers for the assistant (no question text) |
| `POST` | `/api/v1/ai-chat/knowledge/reload` | Re-index the assistant documents (administrators) |
| `GET` | `/api/v1/ai-chat/kova/audit` | Kova AI audit log: who ran which tool (administrators; no question text) |
| `PATCH` | `/api/v1/ai-chat/kova/backup-conversations` | Switch whether Kova AI conversations are included in database backups (administrators) |
| `GET` | `/api/v1/ai-chat/kova/chats` | My Kova AI chats |
| `DELETE` | `/api/v1/ai-chat/kova/chats/{id}` | Delete one of my Kova AI chats |
| `GET` | `/api/v1/ai-chat/kova/chats/{id}` | The questions and notes of one of my Kova AI chats |
| `PATCH` | `/api/v1/ai-chat/kova/chats/{id}` | Rename one of my Kova AI chats |
| `POST` | `/api/v1/ai-chat/kova/chats/note` | Save a help answer into a Kova AI chat |
| `GET` | `/api/v1/ai-chat/kova/corrections` | The corrected answers administrators wrote (administrators) |
| `DELETE` | `/api/v1/ai-chat/kova/corrections/{id}` | Stop using a corrected answer (administrators) |
| `GET` | `/api/v1/ai-chat/kova/data` | Kova AI data sizes, retention and the conversation-backup switch (administrators) |
| `GET` | `/api/v1/ai-chat/kova/export/{id}` | Download a Kova AI answer as csv, xlsx or pdf (only the person who asked, within 10 minutes) |
| `POST` | `/api/v1/ai-chat/kova/feedback` | Like or dislike one Kova AI answer (value 1 or -1), with an optional reason and comment |
| `POST` | `/api/v1/ai-chat/kova/feedback/{id}/fix` | Write the right answer for a disliked question; it is used first for that kind of question (administrators) |
| `POST` | `/api/v1/ai-chat/kova/feedback/{id}/ignore` | The dislike was not right: it stops having any effect (administrators) |
| `GET` | `/api/v1/ai-chat/kova/feedback/review` | Disliked Kova AI answers waiting for review (administrators). status = open \| fixed \| ignored |
| `GET` | `/api/v1/ai-chat/kova/feedback/stats` | Likes, dislikes, open dislikes and corrections of the last 30 days (administrators) |
| `GET` | `/api/v1/ai-chat/kova/guard` | People with refused requests or a block, with their latest masked requests (administrators) |
| `POST` | `/api/v1/ai-chat/kova/guard/{userId}/unlock` | Switch Kova AI back on for a person (administrators). An administrator who was switched off needs the developer PIN |
| `GET` | `/api/v1/ai-chat/kova/guard/me` | Is Kova AI blocked for me (one day or until switched on), and until when |
| `DELETE` | `/api/v1/ai-chat/kova/history` | Delete all my Kova AI history |
| `GET` | `/api/v1/ai-chat/kova/history` | My Kova AI questions inside the keep time (3 days unless an administrator changed it) |
| `GET` | `/api/v1/ai-chat/kova/history-days` | How many days Kova AI chats are kept |
| `PATCH` | `/api/v1/ai-chat/kova/history-days` | Change how many days Kova AI chats are kept, 1 to 365 (administrators); older chats are deleted at once |
| `DELETE` | `/api/v1/ai-chat/kova/history/{id}` | Delete one of my Kova AI history entries |
| `GET` | `/api/v1/ai-chat/kova/load` | Kova AI load: CPU, memory, graphics card, response time, line and rules (administrators) |
| `POST` | `/api/v1/ai-chat/kova/load/enabled` | Switch every Kova AI feature on or off (administrators) |
| `GET` | `/api/v1/ai-chat/kova/load/me` | Is the AI on, slowed down or paused, and my place in line (any signed-in person) |
| `POST` | `/api/v1/ai-chat/kova/load/settings` | Change the Kova AI load rules (administrators) |
| `GET` | `/api/v1/ai-chat/kova/setup` | Kova AI setup status: engine, model, hardware, and the steps still to do |
| `GET` | `/api/v1/ai-chat/kova/setup/engine` | Progress of the Kova AI engine install |
| `POST` | `/api/v1/ai-chat/kova/setup/engine` | Download, check, unpack and start the Kova AI engine on the server (administrators) |
| `POST` | `/api/v1/ai-chat/kova/setup/engine/cancel` | Cancel the Kova AI engine install (administrators) |
| `POST` | `/api/v1/ai-chat/kova/setup/engine/check` | Check a folder or USB stick holding the AI engine zip (administrators) |
| `GET` | `/api/v1/ai-chat/kova/setup/import` | Progress of the Kova AI model import |
| `POST` | `/api/v1/ai-chat/kova/setup/import` | Import the Kova AI model from a folder on the server (administrators) |
| `POST` | `/api/v1/ai-chat/kova/setup/import/cancel` | Cancel the Kova AI model import (administrators) |
| `POST` | `/api/v1/ai-chat/kova/setup/import/check` | Check a folder holding a copied Kova AI model (administrators) |
| `GET` | `/api/v1/ai-chat/kova/setup/pull` | Progress of the Kova AI model download |
| `POST` | `/api/v1/ai-chat/kova/setup/pull` | Download the Kova AI model on the server (administrators) |
| `POST` | `/api/v1/ai-chat/kova/setup/pull/cancel` | Cancel the Kova AI model download (administrators) |
| `GET` | `/api/v1/ai-chat/logs` | Recent assistant questions and answers (administrators). filter = failed \| down \| up |
| `POST` | `/api/v1/ai-chat/stream` | Chat with AI assistant, streamed (text/event-stream) |
| `POST` | `/api/v1/ai-chat/tools/ask` | Kova AI: turn a request into a read-only tool call and return the result (local model) |

## Alert Settings

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/alert-settings` | All alerts with their switches, thresholds, destinations and the Jira card |
| `PUT` | `/api/v1/alert-settings/{key}` | Change one setting: an alert (on/off, threshold, destinations) or master / dest.telegram / dest.discord / jira.create |
| `PUT` | `/api/v1/alert-settings/group/{group}` | Switch a whole group of alerts on or off |
| `POST` | `/api/v1/alert-settings/jira/test` | Check the Jira login and project without creating a ticket |
| `GET` | `/api/v1/alert-settings/online` | Who is online right now (from the app heartbeat) |
| `POST` | `/api/v1/alert-settings/online/post` | Post the "who is online" list to the channels that receive it |
| `POST` | `/api/v1/alert-settings/test/{dest}` | Send one test message per channel to Telegram or Discord |

## analytics

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/analytics/config` | _no description_ |
| `PUT` | `/api/v1/analytics/config` | _no description_ |
| `POST` | `/api/v1/analytics/error/resolve` | _no description_ |
| `POST` | `/api/v1/analytics/error/track` | _no description_ |
| `POST` | `/api/v1/analytics/feature/usage` | _no description_ |
| `GET` | `/api/v1/analytics/health` | _no description_ |
| `POST` | `/api/v1/analytics/page/end` | _no description_ |
| `POST` | `/api/v1/analytics/page/visit` | _no description_ |
| `POST` | `/api/v1/analytics/session/end` | _no description_ |
| `POST` | `/api/v1/analytics/session/start` | _no description_ |
| `PUT` | `/api/v1/analytics/settings` | _no description_ |
| `GET` | `/api/v1/analytics/status` | _no description_ |
| `POST` | `/api/v1/analytics/track/error` | _no description_ |
| `POST` | `/api/v1/analytics/track/session` | _no description_ |
| `GET` | `/api/v1/analytics/user` | _no description_ |
| `GET` | `/api/v1/analytics/user/export` | _no description_ |
| `GET` | `/api/v1/analytics/users` | _no description_ |

## Application

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/` | Get application information |
| `GET` | `/api/v1/health` | Health check endpoint |

## Authentication

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/auth/change-password` | Change user password |
| `POST` | `/api/v1/auth/heartbeat` | Presence signal from the app (who is online) |
| `POST` | `/api/v1/auth/login` | User login |
| `POST` | `/api/v1/auth/logout` | User logout |
| `GET` | `/api/v1/auth/me` | Get current user profile |
| `GET` | `/api/v1/auth/me/recent-logins` | Own recent sign-ins (My Profile) |
| `POST` | `/api/v1/auth/refresh` | Refresh access token |
| `POST` | `/api/v1/auth/register` | Register new user (Admin only) |
| `GET` | `/api/v1/auth/usernames` | Get usernames only (no sensitive data) |
| `GET` | `/api/v1/auth/users-list` | Get list of all users for dropdown (authenticated admins only) |

## Backup & Restore

| Method | Path | What it does |
| --- | --- | --- |
| `DELETE` | `/api/v1/admin/backup/{filename}` | Delete backup file |
| `POST` | `/api/v1/admin/backup/create` | Create database backup |
| `GET` | `/api/v1/admin/backup/list` | List all available backups |
| `POST` | `/api/v1/admin/backup/restore` | Restore database from backup |
| `GET` | `/api/v1/admin/backup/schedule` | Automatic backup settings and the result of the last run |
| `PUT` | `/api/v1/admin/backup/schedule` | Change the automatic backup: enabled, time (HH:mm) and keepDays |
| `POST` | `/api/v1/admin/backup/schedule/run-now` | Start an automatic-style backup now (returns at once; the status shows when it is done) |
| `GET` | `/api/v1/admin/backup/verify/{filename}` | Verify backup integrity |

## cashbook

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/cashbook/interest-rate` | _no description_ |
| `GET` | `/api/v1/cashbook/member/balance` | _no description_ |
| `GET` | `/api/v1/cashbook/members/active` | _no description_ |
| `GET` | `/api/v1/cashbook/report` | _no description_ |
| `GET` | `/api/v1/cashbook/transactions` | _no description_ |

## Client Logs

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/client-logs` | Ingest a batch of client-side (desktop app) log entries |

## Compulsory Deposit Transactions

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/transactions/cd/charge` | Bulk CD charge: debit each member's Compulsory Deposit, credit the head (RD/CD Transaction Legacy) |
| `GET` | `/api/v1/transactions/cd/charge-heads` | Heads a CD charge can be credited to |
| `GET` | `/api/v1/transactions/cd/income-heads` | Get Income Ledger heads from main table |
| `GET` | `/api/v1/transactions/cd/members` | Get list of members for CD transaction matrix |
| `POST` | `/api/v1/transactions/cd/post` | Execute bulk CD interest/incentive posting |

## consolidation

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/consolidation/report` | _no description_ |

## Dashboard Notices

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/dashboard-notices` | Notices everyone sees, plus the signed-in user's own private notes |
| `POST` | `/api/v1/dashboard-notices` | Post a new dashboard notice |
| `DELETE` | `/api/v1/dashboard-notices/{id}` | Delete a dashboard notice |
| `PUT` | `/api/v1/dashboard-notices/{id}/visibility` | Publish a private note to everyone, or take your own notice back to private |
| `GET` | `/api/v1/dashboard-notices/access` | What the signed-in user may do on the notice board |
| `PUT` | `/api/v1/dashboard-notices/reorder` | Persist a new drag-and-drop order for the board |

## Dashboard Summary

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/dashboard-summary` | Figures for the dashboard widgets (deposits, maturities, applications, members, demand) |
| `GET` | `/api/v1/dashboard-summary/cash-trend` | Cash-In-Hand opening / receipts / payments / closing per day for the last N days (default 7), in one query |

## Database Backup

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/backup/cleanup` | Clean up old backups based on retention policy |
| `POST` | `/api/v1/backup/create` | Create database backup |
| `GET` | `/api/v1/backup/database-info` | Get database configuration information |
| `GET` | `/api/v1/backup/list` | Get list of existing backups |
| `GET` | `/api/v1/backup/test-connection` | Test database connection |
| `POST` | `/api/v1/backup/validate-destination` | Validate backup destination path |

## Day-End Processing

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/day-end/date-policy` | Date settings: every configurable window with its mode (WORKING or SYSTEM) |
| `PUT` | `/api/v1/admin/day-end/date-policy` | Save date settings (a list of { windowKey, mode }); every change is logged |
| `GET` | `/api/v1/admin/day-end/date-policy/export` | Export the date settings as a file |
| `GET` | `/api/v1/admin/day-end/date-policy/history` | Who changed which window, and when |
| `POST` | `/api/v1/admin/day-end/date-policy/import` | Apply an exported date-settings file |
| `POST` | `/api/v1/admin/day-end/date-policy/import/preview` | Check an exported date-settings file and say what it would change (writes nothing) |
| `POST` | `/api/v1/admin/day-end/date-policy/lock` | Lock the date settings again at once |
| `POST` | `/api/v1/admin/day-end/date-policy/unlock` | Unlock the date settings for a short time (password + approver code) |
| `POST` | `/api/v1/admin/day-end/initialize` | Create the genesis getworkingdate row (only when none exists) |
| `POST` | `/api/v1/admin/day-end/initiate` | Initiate day-end processing |
| `GET` | `/api/v1/admin/day-end/processes` | Get all day-end processes |
| `GET` | `/api/v1/admin/day-end/processes/{id}` | Get day-end process by ID |
| `GET` | `/api/v1/admin/day-end/processes/{id}/interest-calculations` | Get interest calculation results for a day-end process |
| `GET` | `/api/v1/admin/day-end/processes/{id}/summary` | Get day-end process summary |
| `GET` | `/api/v1/admin/day-end/snapshot/{date}` | Head-balance snapshot saved by Day-End for a closed day |
| `GET` | `/api/v1/admin/day-end/summary` | Get current day-end summary |
| `DELETE` | `/api/v1/admin/day-end/working-date` | Reset a mis-set initial working date (only before any day-end has completed) |

## daybook

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/daybook/active-members` | _no description_ |
| `POST` | `/api/v1/daybook/calculate-interest` | _no description_ |
| `GET` | `/api/v1/daybook/interest-rate` | _no description_ |
| `GET` | `/api/v1/daybook/report` | _no description_ |
| `GET` | `/api/v1/daybook/report/sb` | _no description_ |

## Deposits

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/deposits/calculate-interest` | Calculate and post interest for all deposits |
| `GET` | `/api/v1/deposits/certificates/download/{fileName}` | Download certificate file |
| `GET` | `/api/v1/deposits/fixed-deposits` | Get all fixed deposits |
| `POST` | `/api/v1/deposits/fixed-deposits` | Create a new fixed deposit |
| `GET` | `/api/v1/deposits/fixed-deposits/{id}` | Get fixed deposit by ID |
| `PUT` | `/api/v1/deposits/fixed-deposits/{id}` | Update fixed deposit |
| `POST` | `/api/v1/deposits/fixed-deposits/{id}/certificate` | Generate fixed deposit certificate |
| `PATCH` | `/api/v1/deposits/fixed-deposits/{id}/close` | Close fixed deposit |
| `PATCH` | `/api/v1/deposits/fixed-deposits/{id}/maturity` | Process fixed deposit maturity |
| `GET` | `/api/v1/deposits/member/{memberNo}` | Get deposits by member Number (e.g. M-001) |
| `GET` | `/api/v1/deposits/members/{memberId}/fixed-deposits` | Get fixed deposits by member ID |
| `GET` | `/api/v1/deposits/members/{memberId}/recurring-deposits` | Get recurring deposits by member ID |
| `POST` | `/api/v1/deposits/members/{memberId}/share-certificate` | Generate share certificate for a member (by member number) |
| `PATCH` | `/api/v1/deposits/rd-installments/{id}/pay` | Pay RD installment |
| `GET` | `/api/v1/deposits/recurring-deposits` | Get all recurring deposits |
| `POST` | `/api/v1/deposits/recurring-deposits` | Create a new recurring deposit |
| `GET` | `/api/v1/deposits/recurring-deposits/{id}` | Get recurring deposit by ID |
| `POST` | `/api/v1/deposits/recurring-deposits/{id}/certificate` | Generate recurring deposit certificate |
| `PATCH` | `/api/v1/deposits/recurring-deposits/{id}/close` | Close recurring deposit |

## Dividend - Calculation

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/dividend/calculation/commit` | Commits the dividend calculation for a financial year into dividend_master — does NOT credit Share Value |
| `GET` | `/api/v1/dividend/calculation/preview` | Read-only preview of the Total Product dividend calculation for a financial year — writes nothing |
| `GET` | `/api/v1/dividend/calculation/rules` | Fixed / Minimum / Maximum dividend rate from Modify Business Rules and the proposed starting rate |
| `GET` | `/api/v1/dividend/calculation/years` | Financial years with their 2026-27 labels, newest first, for the year pickers on the dividend windows |

## Dividend - Credit

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/dividend/credit/commit` | Credits every member's eligible prior-year dividend into their Share Value |
| `GET` | `/api/v1/dividend/credit/preview` | Read-only preview of the prior financial year's dividend that would be credited to Share Value at this year's close — writes nothing |

## Dividend - Share Monthly Balance

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/dividend/share-snapshot` | Capture a month-end Share Capital balance snapshot for every member holding shares |
| `GET` | `/api/v1/dividend/share-snapshot/history/{mbno}` | A member's full Share Capital monthly balance history |
| `GET` | `/api/v1/dividend/share-snapshot/report` | The captured Share Capital balance snapshot for a given month/year |

## Easter eggs

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/easter-eggs/found` | Record that the signed-in user found an Easter egg |
| `GET` | `/api/v1/easter-eggs/me` | Easter-egg hunt progress of the signed-in user |

## Financial Year Management

| Method | Path | What it does |
| --- | --- | --- |
| `DELETE` | `/api/v1/admin/financial-year/{yearCode}` | Delete an un-closed, un-archived financial year |
| `POST` | `/api/v1/admin/financial-year/balance-transfer` | Perform manual balance transfer between accounts |
| `POST` | `/api/v1/admin/financial-year/close-year` | Formally close (lock) a financial year |
| `GET` | `/api/v1/admin/financial-year/closing-entries/{yearCode}` | Preview the closing entries archived for a year (from Transfer Entries), before posting P&L Year End |
| `POST` | `/api/v1/admin/financial-year/create` | Create a financial year (including the genesis year when none exist) |
| `GET` | `/api/v1/admin/financial-year/current` | Get current active financial year |
| `GET` | `/api/v1/admin/financial-year/list` | Get all financial years |
| `POST` | `/api/v1/admin/financial-year/pl-year-end-process` | Initiate P&L Year End Process |
| `POST` | `/api/v1/admin/financial-year/transfer-entries` | Initiate transfer entries for year closing |

## general-ledger

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/general-ledger/head-masters` | Get all head masters for dropdown |
| `GET` | `/api/v1/general-ledger/report` | Generate general ledger report |

## Group Insurance

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/group-insurance/context` | Financial years and the insurance run already posted for each |
| `POST` | `/api/v1/group-insurance/post` | Post the yearly group insurance: one Journal voucher, RD debited for every charged member |
| `POST` | `/api/v1/group-insurance/preview` | Calculate the per-member charges for a lump sum without posting anything |
| `GET` | `/api/v1/group-insurance/runs/{id}` | One posted run with the per-member charges |

## Interest Management

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/interest/current-rate` | Get current interest rate for savings accounts |
| `GET` | `/api/v1/interest/history` | Get interest calculation history |
| `POST` | `/api/v1/interest/preview-calculation` | Preview interest calculation without saving to database |
| `POST` | `/api/v1/interest/preview-yearly-fund` | Preview yearly fund (Interest, Dividend, Insurance) calculation |
| `POST` | `/api/v1/interest/process-yearly-fund` | Process yearly fund calculation and post to ledger |
| `POST` | `/api/v1/interest/reverse-run` | Reverse a posted interest run (contra entries, reason required) |
| `POST` | `/api/v1/interest/update-saving-interest` | Calculate and update saving interest for all eligible members |
| `POST` | `/api/v1/interest/validate-parameters` | Validate interest calculation parameters |

## jotting-report

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/jotting-report` | _no description_ |
| `GET` | `/api/v1/jotting-report/head-masters` | _no description_ |
| `GET` | `/api/v1/jotting-report/offices` | _no description_ |
| `GET` | `/api/v1/jotting-report/wings` | _no description_ |

## Journal Transfer Transactions

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/transactions/journal/post` | Post a multi-row balanced journal entry |

## license

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/license/activate` | _no description_ |
| `GET` | `/api/v1/license/list` | _no description_ |
| `GET` | `/api/v1/license/status` | _no description_ |

## Loan Re-agreement

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/loans/reagreement/{id}` | One re-agreement |
| `POST` | `/api/v1/loans/reagreement/{id}/cancel` | Cancel an open re-agreement (before it is passed) |
| `GET` | `/api/v1/loans/reagreement/{id}/document` | The saved (issued) agreement as text, PDF or image |
| `GET` | `/api/v1/loans/reagreement/{id}/draft` | Watermarked DRAFT agreement for signing before pass (generated, not stored) |
| `GET` | `/api/v1/loans/reagreement/{id}/log` | Event log of a re-agreement |
| `POST` | `/api/v1/loans/reagreement/apply` | Apply for a re-agreement: creates the pending case and the re-agreement record |
| `GET` | `/api/v1/loans/reagreement/by-case/{caseNo}` | Re-agreement that created (or is creating) a new loan case |
| `GET` | `/api/v1/loans/reagreement/eligibility/{caseNo}` | Is this loan eligible for a re-agreement (hard checks + Business Rules)? |
| `GET` | `/api/v1/loans/reagreement/history/{mbno}/{caseNo}` | Chain of cases and re-agreements around a loan case |
| `GET` | `/api/v1/loans/reagreement/member/{mbno}/loans` | Active loans of a member that can be re-agreed |
| `GET` | `/api/v1/loans/reagreement/open` | Open (not yet passed or cancelled) re-agreements |
| `POST` | `/api/v1/loans/reagreement/quote` | Read-only quote: all figures of the new agreement (nothing is saved) |

## Loans

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/loans/amortization-schedule` | Generate amortization schedule |
| `POST` | `/api/v1/loans/calculate-emi` | Calculate EMI for given parameters |
| `GET` | `/api/v1/loans/case/{caseNo}` | Get loan details by case number |
| `GET` | `/api/v1/loans/case/{caseNo}/consolidation-chain` | Full multi-hop consolidation chain for a case — every absorbed predecessor through to the currently-active head |
| `GET` | `/api/v1/loans/case/{caseNo}/repayment-summary` | Repayment totals (paid/principal/interest/penal) for one loan case |
| `GET` | `/api/v1/loans/cases` | Get all loan cases for processing |
| `GET` | `/api/v1/loans/due-status/{caseNo}` | What a loan currently owes, oldest-unpaid-first, including tiered penal |
| `POST` | `/api/v1/loans/early-closure/execute/{caseNo}` | Retired (ES-580): use POST early-closure/hold/:caseNo, which raises the closure in Past Transaction |
| `POST` | `/api/v1/loans/early-closure/hold/{caseNo}` | Raise the early-closure voucher in Past Transaction (ES-556) |
| `GET` | `/api/v1/loans/early-closure/payroll-lag-refunds/{caseNo}` | Delayed predecessor-payroll principal already returned to the member (ES-522) |
| `POST` | `/api/v1/loans/early-closure/payroll-lag-refunds/{caseNo}` | Record that delayed predecessor-payroll principal was returned to the member (ES-522) |
| `GET` | `/api/v1/loans/early-closure/pending` | Early closures waiting in Past Transaction (ES-556) |
| `POST` | `/api/v1/loans/early-closure/quote/{caseNo}` | Read-only early-closure quote using the true reducing-balance schedule |
| `GET` | `/api/v1/loans/eligibility/{memberNo}` | Loan eligibility for a member, loan type and amount (read-only) |
| `GET` | `/api/v1/loans/excess-payments/{mbno}/{caseNo}` | Excess (above-EMI / advance) payments received on one loan — ES-551 |
| `GET` | `/api/v1/loans/generate/loan-case-number` | Generate next sequential loan case number |
| `POST` | `/api/v1/loans/loan-application` | Save a new loan application |
| `GET` | `/api/v1/loans/master/{caseNo}` | Get loan from loan_master (active loans) |
| `GET` | `/api/v1/loans/master/{caseNo}/emi-schedule` | Get EMI schedule for loan from loan_master with payment status |
| `GET` | `/api/v1/loans/member/{mbno}/repayment-history` | Full repayment ledger history for a member, across all their loans |
| `GET` | `/api/v1/loans/member/{memberNo}/all` | Get all loans for a member from loan_pending |
| `GET` | `/api/v1/loans/member/{memberNo}/balances` | Share, regular-loan and emergency-loan balances of a member (Loan Application Financial Summary) |
| `GET` | `/api/v1/loans/member/{memberNo}/cases` | Get loan cases for a specific member |
| `GET` | `/api/v1/loans/member/{memberNo}/master` | Get all active loans for a member from loan_master |
| `GET` | `/api/v1/loans/member/{memberNo}/pending` | Get pending loans for a specific member |
| `GET` | `/api/v1/loans/member/{memberNo}/surety-cases` | Get all loan cases for a member (pending + active) for surety change form |
| `GET` | `/api/v1/loans/month-end/history/{mbno}` | A member's full month-end loan balance history |
| `GET` | `/api/v1/loans/month-end/report` | The captured month-end loan balance snapshot for a given month/year |
| `POST` | `/api/v1/loans/month-end/snapshot` | Capture a month-end loan balance snapshot for every member with an active loan |
| `GET` | `/api/v1/loans/pending/{caseNo}` | Get loan from loan_pending (pending loans) |
| `GET` | `/api/v1/loans/position/{mbno}/{caseNo}` | Loan Position: ledger vs loan record, schedule position, closure and notices — worked out now, nothing stored |
| `POST` | `/api/v1/loans/position/acknowledge` | Save a "checked" confirmation for a Loan Position notice |
| `GET` | `/api/v1/loans/rate-defaults` | Interest / penal rate a loan type gets from Business Rules (shown on the Sanction screen) |
| `POST` | `/api/v1/loans/repayment` | Retired (ES-828): use POST repayment/hold, which raises the repayment in Past Transaction |
| `POST` | `/api/v1/loans/repayment/hold` | Raise the loan-repayment voucher in Past Transaction (ES-558) |
| `GET` | `/api/v1/loans/repayment/pending/{mbno}/{caseNo}` | The repayment waiting in Past Transaction for a loan, if any (ES-558) |
| `POST` | `/api/v1/loans/repayment/preview` | How an amount would be applied to the dues now (nothing saved) (ES-558) |
| `POST` | `/api/v1/loans/sanction-preview/{caseNo}` | Real monthly installment and total interest for a pending case at a given amount / tenure / rate |
| `PATCH` | `/api/v1/loans/sanction/{caseNo}` | Update loan with sanction details |
| `GET` | `/api/v1/loans/sanctioned` | Get all sanctioned loan cases ready for disbursement |
| `GET` | `/api/v1/loans/search/member-loans` | Search loans across loan_master and loan_pending |
| `GET` | `/api/v1/loans/surety/{caseNo}` | Get current sureties for a loan case |
| `PATCH` | `/api/v1/loans/surety/{caseNo}` | Change loan sureties (guarantors) |
| `GET` | `/api/v1/loans/surety/validate/{memberNo}` | Validate if a member can be a surety |

## Log Policy

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/log-policy` | Current log policy, defaults, limits, disk use per log kind, last cleanup |
| `PUT` | `/api/v1/admin/log-policy` | Change the log policy (developer token required) |
| `POST` | `/api/v1/admin/log-policy/reset` | Reset the log policy to the defaults (developer token required) |
| `POST` | `/api/v1/admin/log-policy/run-cleanup` | Run the log cleanup now (developer token required) |
| `POST` | `/api/v1/admin/log-policy/unlock` | Check the developer PIN on the server; returns a 15-minute developer token |

## Member Balance Transfer

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/transactions/member-balance-transfer/generate` | Preview the member-wise transfer between two heads (nothing is posted) |
| `POST` | `/api/v1/transactions/member-balance-transfer/post` | Save the member-wise transfer as a PENDING journal voucher (ES-695). Nothing moves until it is passed in Pass Transactions, where it can also be reversed or rejected. Amounts are recomputed on the server. |

## Member Status

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/member-status/{memberNo}/check` | Active/inactive status of one member and any warnings |
| `GET` | `/api/v1/member-status/{memberNo}/history` | Mark-inactive / re-activate history of one member |
| `POST` | `/api/v1/member-status/{memberNo}/inactive` | Manually mark a member inactive (warnings need force=true) |
| `POST` | `/api/v1/member-status/{memberNo}/reactivate` | Make an inactive member active again |
| `GET` | `/api/v1/member-status/list` | Members for one category (ready \| retired-rd \| upcoming) |
| `GET` | `/api/v1/member-status/summary` | Counts: ready to mark inactive / retired with RD left / retiring soon |

## member-ledger

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/member-ledger/detail-columnar` | _no description_ |
| `GET` | `/api/v1/member-ledger/detail-report` | _no description_ |
| `GET` | `/api/v1/member-ledger/head-masters` | _no description_ |
| `GET` | `/api/v1/member-ledger/member-context` | _no description_ |
| `GET` | `/api/v1/member-ledger/report` | _no description_ |
| `GET` | `/api/v1/member-ledger/validate-member` | _no description_ |

## Members

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/members` | Get all members with pagination |
| `POST` | `/api/v1/members` | Retired - use POST /members/save-member (Member Master) |
| `DELETE` | `/api/v1/members/{id}` | Delete member |
| `GET` | `/api/v1/members/{id}` | Get member by ID |
| `PATCH` | `/api/v1/members/{id}` | Retired - change a member in Member Master |
| `DELETE` | `/api/v1/members/{id}/signature` | Delete member signature |
| `GET` | `/api/v1/members/{id}/signature` | Get member signature image (id = member number) |
| `POST` | `/api/v1/members/{id}/signature` | Upload member signature |
| `GET` | `/api/v1/members/balance/{memberNo}` | Get comprehensive member balance |
| `GET` | `/api/v1/members/balance/{memberNo}/quick` | Get quick balance summary |
| `GET` | `/api/v1/members/complete-detail/{memberNo}` | Get every detail held for one member (read-only) |
| `GET` | `/api/v1/members/details/{memberNo}` | Get member details by member number |
| `GET` | `/api/v1/members/find/{memberNo}` | Find member by member number |
| `GET` | `/api/v1/members/generate/member-number` | Preview the next member number (read-only, does not consume the number) |
| `GET` | `/api/v1/members/lookup` | Lookup members for forms and dropdowns |
| `POST` | `/api/v1/members/master/{mbno}/document` | Upload a KYC document (body: docType) for a member |
| `DELETE` | `/api/v1/members/master/{mbno}/document/{id}` | Delete a KYC document |
| `GET` | `/api/v1/members/master/{mbno}/document/{id}` | Stream/download a KYC document file |
| `GET` | `/api/v1/members/master/{mbno}/documents` | List KYC documents for a member |
| `DELETE` | `/api/v1/members/master/{mbno}/photo/{type}` | Delete photo for member_master member |
| `GET` | `/api/v1/members/master/{mbno}/photo/{type}` | Get photo for member_master member |
| `POST` | `/api/v1/members/master/{mbno}/photo/{type}` | Upload photo for member_master member (type: profile \| doc_front \| doc_back) |
| `DELETE` | `/api/v1/members/master/{mbno}/signature` | Delete signature for legacy member_master member |
| `GET` | `/api/v1/members/master/{mbno}/signature` | Get signature image for legacy member_master member |
| `POST` | `/api/v1/members/master/{mbno}/signature` | Upload signature for legacy member_master member |
| `GET` | `/api/v1/members/quick-accounts` | _no description_ |
| `GET` | `/api/v1/members/quick-search` | Quick Search: a few members by number or name (login required) |
| `POST` | `/api/v1/members/save-member` | Save member to legacy member_master table |
| `GET` | `/api/v1/members/statistics` | Get member statistics |

## Mobile

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/mobile/config` | Feature flags, Terms/Privacy versions and contacts |
| `GET` | `/api/v1/mobile/documents/{key}` | The newest Terms (terms) or Privacy (privacy) text |
| `GET` | `/api/v1/mobile/status` | Server open/closed, maintenance, minimum app version, server time |

## Mobile auth

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/mobile/auth/activate` | Step 1 of activation: member number + staff activation code |
| `POST` | `/api/v1/mobile/auth/activate/complete` | Step 2 of activation: set MPIN, accept Terms, bind this phone |
| `POST` | `/api/v1/mobile/auth/activation-request` | Ask the society to activate my app (staff will call back) |
| `GET` | `/api/v1/mobile/auth/activation-request/status` | Where is my activation request? (only for a request sent from this phone; send X-Device-Id) |
| `POST` | `/api/v1/mobile/auth/deactivate` | Switch off my mobile access (App Code approval for DEACTIVATE_ACCESS in X-Step-Up-Approval) |
| `GET` | `/api/v1/mobile/auth/devices` | My trusted phones |
| `DELETE` | `/api/v1/mobile/auth/devices/{id}` | Remove another phone (App Code approval for ADD_REMOVE_DEVICE in X-Step-Up-Approval) |
| `POST` | `/api/v1/mobile/auth/login` | Sign in with member number + MPIN |
| `POST` | `/api/v1/mobile/auth/logout` | Sign out this phone |
| `POST` | `/api/v1/mobile/auth/mpin/change` | Change MPIN (needs the current MPIN and an App Code approval for CHANGE_MPIN in X-Step-Up-Approval) |
| `POST` | `/api/v1/mobile/auth/refresh` | Exchange a refresh token for a new pair (the old one stops working) |
| `POST` | `/api/v1/mobile/auth/step-up` | Check the App Code and get a 2-minute approval for one sensitive action |

## Mobile Control Center

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/mobile/activation-requests` | Activation requests sent from the app (status NEW, CALLED_BACK, APPROVED, REJECTED or ALL) |
| `POST` | `/api/v1/admin/mobile/activation-requests/{id}/approve` | Approve after the call-back: issues the activation code (shown once) |
| `POST` | `/api/v1/admin/mobile/activation-requests/{id}/called-back` | _no description_ |
| `POST` | `/api/v1/admin/mobile/activation-requests/{id}/reject` | _no description_ |
| `GET` | `/api/v1/admin/mobile/audit` | Search the member-app audit trail by member, device, IP, event, result and dates |
| `GET` | `/api/v1/admin/mobile/audit/export` | The same search as CSV text (read-only, at most 5000 rows); the window saves it as a file |
| `GET` | `/api/v1/admin/mobile/blocklist` | Phones and IP addresses currently blocked from the app |
| `POST` | `/api/v1/admin/mobile/blocklist` | Block a phone (device reference from the audit trail) or an IP address |
| `POST` | `/api/v1/admin/mobile/blocklist/{id}/unblock` | _no description_ |
| `GET` | `/api/v1/admin/mobile/broadcasts` | Messages sent or scheduled, with how many members have seen each |
| `POST` | `/api/v1/admin/mobile/broadcasts` | Send a message to members, now or at a time inside office hours |
| `POST` | `/api/v1/admin/mobile/broadcasts/{id}/cancel` | _no description_ |
| `GET` | `/api/v1/admin/mobile/broadcasts/options` | _no description_ |
| `POST` | `/api/v1/admin/mobile/broadcasts/preview` | _no description_ |
| `GET` | `/api/v1/admin/mobile/certificates` | Certificates members asked for and share certificates of the office; what waits comes first |
| `POST` | `/api/v1/admin/mobile/certificates/{id}/give` | Give the scan to the member. Refused (409) when it is not the scan on the screen, or when a no-dues member has a running loan. |
| `GET` | `/api/v1/admin/mobile/certificates/{id}/paper` | The text of a balance certificate, to print and sign |
| `POST` | `/api/v1/admin/mobile/certificates/{id}/refuse` | Refuse with a reason the member can read |
| `GET` | `/api/v1/admin/mobile/certificates/{id}/scan` | The uploaded scan, as the member will get it |
| `POST` | `/api/v1/admin/mobile/certificates/{id}/scan` | Upload the signed paper (PDF, JPG or PNG, 5 MB). The member does not see it yet. |
| `POST` | `/api/v1/admin/mobile/certificates/{id}/take-back` | A wrong paper was given: take it out of the app; the request waits again |
| `GET` | `/api/v1/admin/mobile/certificates/counts` | How many certificates wait, are ready and were refused |
| `POST` | `/api/v1/admin/mobile/certificates/share` | Start a share certificate for one member; the member sees it only when it is given |
| `GET` | `/api/v1/admin/mobile/changes` | Changes of details members asked for; what the office has to do comes first |
| `GET` | `/api/v1/admin/mobile/changes/{id}` | One request: old and new value, and the registered number to call |
| `POST` | `/api/v1/admin/mobile/changes/{id}/approve` | Approve. An address changes at once, a phone number or nominee after the waiting time. Phone and nominee: not by the person who called. |
| `POST` | `/api/v1/admin/mobile/changes/{id}/called-back` | The member was called on the registered number and confirmed the change |
| `POST` | `/api/v1/admin/mobile/changes/{id}/refuse` | Refuse with a reason the member can read; possible until the change has taken effect |
| `GET` | `/api/v1/admin/mobile/changes/counts` | How many wait for a call, for an approval and for their time |
| `GET` | `/api/v1/admin/mobile/content` | FAQ, contacts, office timings, Terms and Privacy with their version history |
| `POST` | `/api/v1/admin/mobile/content/{key}` | Publish a new version of the FAQ, contacts, Terms or Privacy |
| `GET` | `/api/v1/admin/mobile/content/{key}/{version}` | _no description_ |
| `POST` | `/api/v1/admin/mobile/content/office` | _no description_ |
| `GET` | `/api/v1/admin/mobile/dashboard` | Adoption, active members, app versions, failures and what is waiting (ES-238) |
| `GET` | `/api/v1/admin/mobile/features` | Feature switches, minimum/latest app versions and the maintenance message |
| `POST` | `/api/v1/admin/mobile/features/flags/{key}` | Switch one feature on or off for every member |
| `POST` | `/api/v1/admin/mobile/features/maintenance` | Turn maintenance mode on or off (the app shows the message instead of data) |
| `POST` | `/api/v1/admin/mobile/features/versions/{platform}` | Set the latest and the lowest allowed app version (older apps are told to update) |
| `GET` | `/api/v1/admin/mobile/health` | Server, database, member API traffic of the last hour, queue and alert channels (ES-244) |
| `GET` | `/api/v1/admin/mobile/members` | Search members with their mobile access status |
| `GET` | `/api/v1/admin/mobile/members/{mbno}` | One member: access, phones, codes, requests, recent activity |
| `POST` | `/api/v1/admin/mobile/members/{mbno}/activation-code` | Issue a one-time activation code (shown once) |
| `POST` | `/api/v1/admin/mobile/members/{mbno}/block` | Block mobile access (fraud, death, dispute) |
| `POST` | `/api/v1/admin/mobile/members/{mbno}/reset-mpin` | Staff-assisted MPIN reset: sign out everywhere and issue a new code |
| `POST` | `/api/v1/admin/mobile/members/{mbno}/sign-out-all` | Lost phone: revoke every phone and session |
| `POST` | `/api/v1/admin/mobile/members/{mbno}/unblock` | Unblock mobile access |
| `POST` | `/api/v1/admin/mobile/members/{mbno}/unlock` | Unlock a member locked by wrong MPINs |
| `POST` | `/api/v1/admin/mobile/members/{mbno}/verify-app-code` | Check the App Code a member reads out from his phone |
| `GET` | `/api/v1/admin/mobile/monitors` | Last 24 hours: failed sign-ins, lockouts, top failing IPs and members |
| `GET` | `/api/v1/admin/mobile/phone-quality` | How many active members have a usable registered phone (missing / invalid / shared) |
| `GET` | `/api/v1/admin/mobile/phone-quality/members` | Members with a missing, invalid or shared phone, to correct at the counter |
| `GET` | `/api/v1/admin/mobile/questions` | Members' questions: the ones that wait first, longest waiting on top |
| `POST` | `/api/v1/admin/mobile/questions/{id}/answer` | Answer the member. Refused (409) when there is a newer message than the one on the screen. |
| `POST` | `/api/v1/admin/mobile/questions/{id}/open` | Open one question; the member then sees that the office has read it |
| `GET` | `/api/v1/admin/mobile/questions/counts` | How many questions are new, read and answered, and how many wait for an answer |

## Mobile member data

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/mobile/accounts` | Shares, compulsory deposit and savings accounts |
| `GET` | `/api/v1/mobile/calendar` | Society calendar: one month of holidays and events for this member (read-only) |
| `GET` | `/api/v1/mobile/calendar/upcoming` | Society calendar: upcoming holidays and events for this member (read-only) |
| `GET` | `/api/v1/mobile/certificates` | Own certificates and requests, newest first (cursor paging) |
| `POST` | `/api/v1/mobile/certificates` | Ask for a balance or no-dues certificate. The same Idempotency-Key gives the same request back, never a second one. |
| `GET` | `/api/v1/mobile/certificates/{id}` | One own certificate or request |
| `GET` | `/api/v1/mobile/certificates/{id}/pdf` | The signed certificate as a PDF, once it is ready |
| `GET` | `/api/v1/mobile/changes` | Own requests to change a detail, newest first (cursor paging) |
| `POST` | `/api/v1/mobile/changes` | Ask for another phone number, address or nominee. The same Idempotency-Key gives the same request back, never a second one. |
| `GET` | `/api/v1/mobile/changes/{id}` | One own request to change a detail |
| `POST` | `/api/v1/mobile/changes/{id}/stop` | Stop an own request. Works until the change has taken effect; needs no App Code. |
| `GET` | `/api/v1/mobile/consent` | Terms/Privacy versions the member still has to accept |
| `POST` | `/api/v1/mobile/consent` | Accept the newest Terms and/or Privacy |
| `GET` | `/api/v1/mobile/deposits/recurring` | Own recurring deposit (RD/CD): balance, months of this financial year and the interest estimate |
| `GET` | `/api/v1/mobile/earnings` | Own dividend and deposit interest of the last five financial years, only what was really credited |
| `GET` | `/api/v1/mobile/home` | One-call dashboard: balances, next EMI, notice count |
| `GET` | `/api/v1/mobile/insurance` | Group insurance: premiums taken from the deposit, and the nominee |
| `GET` | `/api/v1/mobile/ledger` | Passbook / member ledger for a date range, newest first. Older than 12 months needs the App Code approval (LARGE_STATEMENT). |
| `GET` | `/api/v1/mobile/loans` | Own loans (active first) |
| `GET` | `/api/v1/mobile/loans/{loanType}/{caseNo}` | One loan: identified by loan type + case number (case numbers alone are not unique) |
| `GET` | `/api/v1/mobile/loans/{loanType}/{caseNo}/closure-quote` | What it costs to close one own loan early. Nothing is booked. |
| `GET` | `/api/v1/mobile/loans/{loanType}/{caseNo}/papers` | Papers of one own loan that really exist (new agreements) |
| `GET` | `/api/v1/mobile/loans/{loanType}/{caseNo}/papers/{id}/pdf` | The member's copy of a new agreement as PDF, without signatures and sureties |
| `GET` | `/api/v1/mobile/loans/{loanType}/{caseNo}/payments` | Repayments received, newest first (cursor paging) |
| `GET` | `/api/v1/mobile/loans/{loanType}/{caseNo}/schedule` | EMI schedule |
| `GET` | `/api/v1/mobile/loans/eligibility` | The largest new loan of each kind, by the rules of the desktop |
| `GET` | `/api/v1/mobile/loans/surety` | Running loans of other members this member is surety for: name, kind of loan, paid on time |
| `GET` | `/api/v1/mobile/notices` | Notices published for the mobile app and meant for this member |
| `GET` | `/api/v1/mobile/profile` | Own profile and nominee (identifiers masked) |
| `GET` | `/api/v1/mobile/requests` | Own questions to the office, newest first (cursor paging) |
| `POST` | `/api/v1/mobile/requests` | Ask the office a question. The same Idempotency-Key gives the same question back, never a second one. |
| `GET` | `/api/v1/mobile/requests/{id}` | One own question with all its messages |
| `POST` | `/api/v1/mobile/requests/{id}/messages` | Write more in an own question; it then waits for the office again |
| `POST` | `/api/v1/mobile/requests/{id}/read` | The member has read the answer (up to message `upTo`, or everything) |
| `GET` | `/api/v1/mobile/salary-deductions` | Own monthly deductions of the last twelve months: asked, received, parts and what is missing |
| `GET` | `/api/v1/mobile/statements/ledger` | Ledger statement as a PDF (legacy letterhead). Max 2 at a time, per-member daily cap. Older than 12 months needs the App Code approval (LARGE_STATEMENT). |

## Notification Centre

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/notification-centre/{id}/read` | Mark one notification as read |
| `POST` | `/api/v1/notification-centre/{id}/unread` | Mark one notification as unread |
| `GET` | `/api/v1/notification-centre/list` | Notifications with filters (status, kind, severity, unreadOnly, search) and paging |
| `POST` | `/api/v1/notification-centre/read-all` | Mark every open notification (optionally one kind) as read |
| `GET` | `/api/v1/notification-centre/summary` | Unread / open counts for the current user |
| `POST` | `/api/v1/notification-centre/sync` | Re-check the data now and refresh the notifications |

## Notifications

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/notifications/cancel-batch` | Cancel a batch of queued notifications by their ids |
| `GET` | `/api/v1/notifications/channel-status` | Configured/available notification channels and their status (SMS/email/etc.) |
| `GET` | `/api/v1/notifications/history` | List recent notification log entries (default last 100) |
| `POST` | `/api/v1/notifications/queue-manual` | Queue a manual notification to a member for later sending |
| `POST` | `/api/v1/notifications/queue-transaction-alert` | Queue a transaction alert notification for a member |
| `POST` | `/api/v1/notifications/send-batch` | Send a batch of queued notifications by their ids |
| `POST` | `/api/v1/notifications/send-manual` | Queue a manual notification to a member (use send-one/send-batch to deliver it) |
| `POST` | `/api/v1/notifications/send-one/{id}` | Send a single queued notification by its log id |
| `GET` | `/api/v1/notifications/stats` | Notification counts/stats (sent, failed, pending) |
| `POST` | `/api/v1/notifications/trigger-emi-check` | Manually run the EMI-due check and queue EMI reminder alerts |
| `POST` | `/api/v1/notifications/trigger-maturity-check` | Manually run the deposit-maturity check and queue maturity alerts |

## Onboarding

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/onboarding/checklist` | Getting-started checklist and its progress for the current user |
| `POST` | `/api/v1/onboarding/checklist` | Tick a checklist item (profile, password, tour, slides, dismissed, window:<ACTION>) |
| `POST` | `/api/v1/onboarding/checklist/show` | Show the checklist again after it was hidden |
| `POST` | `/api/v1/onboarding/complete` | Mark the walkthrough finished or skipped |
| `POST` | `/api/v1/onboarding/event` | Record a walkthrough event for the admin insights |
| `PUT` | `/api/v1/onboarding/global-mode` | Admin: global default for everyone who has not set their own |
| `PUT` | `/api/v1/onboarding/preference` | Current user's own preference: default \| first \| always \| never |
| `GET` | `/api/v1/onboarding/profile` | Own profile summary for the welcome card |
| `GET` | `/api/v1/onboarding/report` | Admin: walkthrough completion funnel and terms acceptance report |
| `GET` | `/api/v1/onboarding/status` | Should the walkthrough start for the current user, and under which mode; plus terms acceptance |
| `POST` | `/api/v1/onboarding/step` | _no description_ |
| `GET` | `/api/v1/onboarding/terms` | Current Terms & Conditions text and version |
| `PUT` | `/api/v1/onboarding/terms` | Admin: publish new terms; everyone must accept the new version |
| `POST` | `/api/v1/onboarding/terms/accept` | Accept the given version of the terms |
| `POST` | `/api/v1/onboarding/whats-new/seen` | Record that the current user has seen What's New up to this app version |

## print-voucher

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/print-voucher/{voucherNo}` | _no description_ |
| `GET` | `/api/v1/print-voucher/journal/{voucherNo}` | _no description_ |
| `GET` | `/api/v1/print-voucher/journal/list/all` | _no description_ |
| `GET` | `/api/v1/print-voucher/journal/list/by-date` | _no description_ |
| `GET` | `/api/v1/print-voucher/list/all` | _no description_ |
| `GET` | `/api/v1/print-voucher/list/by-date` | _no description_ |

## RD - Balance Events

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/rd/balance/{mbno}/{yearcode}/current` | A member's current RD balance for a financial year |
| `GET` | `/api/v1/rd/balance/{mbno}/{yearcode}/timeline` | A member's full RD balance-event timeline for a financial year |
| `POST` | `/api/v1/rd/balance/{mbno}/{yearcode}/withdraw` | Withdraw from a member's RD balance, enforcing the configured minimum |

## RD - Counter Repayment

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/rd/repayment/{mbno}/{yearcode}` | Record a member's RD/CD payment for one month at the counter — posts a CD voucher, the ledger legs and the cash book |
| `GET` | `/api/v1/rd/repayment/{mbno}/{yearcode}/pending` | A member's 12 RD months for the financial year, with each one's current payment status |
| `GET` | `/api/v1/rd/repayment/{mbno}/{yearcode}/summary` | RD/CD balance, monthly amount, paid this year, locked amount and latest credits for the repayment screen |

## RD - Financial Year Closing

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/rd/closing/{mbno}/{yearcode}/close` | Close one member's RD financial year — credits interest, writes the audit summary, rolls the balance forward |
| `POST` | `/api/v1/rd/closing/{mbno}/{yearcode}/decision` | ES-629: record the employee's Allow / Deny of the full interest for one member's year |
| `POST` | `/api/v1/rd/closing/{mbno}/{yearcode}/decision/clear` | ES-629: take back the decision of one member (back to the default) |
| `GET` | `/api/v1/rd/closing/{mbno}/{yearcode}/explain` | ES-629: one member's month-by-month RD/CD interest calculation, pattern and decision (read-only) |
| `GET` | `/api/v1/rd/closing/{mbno}/{yearcode}/preview` | One member's read-only closing preview |
| `GET` | `/api/v1/rd/closing/{mbno}/history/{fyStartYear}/explain` | ES-629: a PAST financial year's RD/CD interest of one member, worked out from the ledger, with what the legacy posted (read-only) |
| `POST` | `/api/v1/rd/closing/{yearcode}/close-all` | Close every member with RD activity this year in one batch — failures are collected, not fatal to the batch |
| `GET` | `/api/v1/rd/closing/{yearcode}/members` | Every member with RD activity in a financial year (candidates for closing) |
| `GET` | `/api/v1/rd/closing/{yearcode}/preview` | Bulk read-only preview of what closing this year would produce, for the review screen |
| `GET` | `/api/v1/rd/closing/{yearcode}/summary` | Counts of the whole year for the review screen: regular, need a decision, decided |
| `GET` | `/api/v1/rd/closing/history/years` | ES-629: past financial years that have RD/CD money in the ledger (read-only history) |

## RD - Interest Calculation

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/rd/interest/{mbno}/{yearcode}/preview` | Preview a member's RD installment + opening-balance interest for a financial year |

## RD - Member Config

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/rd/member-config/{mbno}/{yearcode}` | Set a member's monthly RD amount for a financial year |
| `GET` | `/api/v1/rd/member-config/{mbno}/{yearcode}/current` | The member's currently-effective monthly RD amount for a financial year |
| `GET` | `/api/v1/rd/member-config/{mbno}/{yearcode}/history` | A member's monthly RD amount change history for a financial year |

## RD - Payment Pattern Eligibility

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/rd/pattern/{mbno}/{yearcode}` | Preview a member's RD payment-pattern eligibility for a financial year |

## Report Head Order

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/report-head-order` | All heads in current report order |
| `PUT` | `/api/v1/report-head-order` | Save the report head order (first code = top) |
| `POST` | `/api/v1/report-head-order/reset` | Reset the report head order to head-code order |

## Reports

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/reports/account-closing` | Get account closing register |
| `GET` | `/api/v1/reports/adhoc-reports` | Get AdHoc reports |
| `GET` | `/api/v1/reports/annual-member-statement` | Get annual member statement |
| `GET` | `/api/v1/reports/balance-sheet` | Get Balance Sheet |
| `POST` | `/api/v1/reports/bank/ledger` | Get bank detail ledger |
| `GET` | `/api/v1/reports/banks` | Get list of bank accounts |
| `POST` | `/api/v1/reports/cashbook/daily` | Get daily cash book report (voucher-wise) |
| `POST` | `/api/v1/reports/cashbook/monthly` | Get monthly cash book summary |
| `POST` | `/api/v1/reports/cashbook2/daily` | Get daily cash book report (head-wise from tblcashbook) |
| `POST` | `/api/v1/reports/defaulters` | Get defaulter list |
| `POST` | `/api/v1/reports/deposit/maturity` | Get deposit maturity report |
| `GET` | `/api/v1/reports/diagnostic` | Run diagnostic check |
| `GET` | `/api/v1/reports/dividend-paid` | Get dividend paid report |
| `GET` | `/api/v1/reports/dividend-report` | Get dividend report |
| `GET` | `/api/v1/reports/dividend-warrant` | Get dividend warrant |
| `GET` | `/api/v1/reports/divisions` | Get division list |
| `GET` | `/api/v1/reports/heads` | Get list of account heads |
| `POST` | `/api/v1/reports/interest-certificate` | Get interest certificate |
| `GET` | `/api/v1/reports/interest-list` | Get interest list |
| `POST` | `/api/v1/reports/jotting` | Get jotting report |
| `POST` | `/api/v1/reports/ledger/detail` | Get detail ledger for a head code |
| `GET` | `/api/v1/reports/lien-account-information` | Get lien account information |
| `GET` | `/api/v1/reports/loan-contributions-register` | Get loan contributions register |
| `GET` | `/api/v1/reports/loan-nil-certificate/{memberNo}` | Get loan nil certificate |
| `GET` | `/api/v1/reports/loan-types` | Get loan types |
| `POST` | `/api/v1/reports/loans/interest-statement` | Get interest receivable/received statement |
| `POST` | `/api/v1/reports/loans/new-disbursed` | Get newly disbursed loans |
| `GET` | `/api/v1/reports/member-balance-range` | Get members by account number range |
| `GET` | `/api/v1/reports/member-ledger` | Get member ledger |
| `GET` | `/api/v1/reports/member-loan-detail` | Get member loan detail report |
| `GET` | `/api/v1/reports/member/{memberNo}/loan-cases` | Get loan cases for a member |
| `POST` | `/api/v1/reports/member/balance-range` | Get members by balance range |
| `POST` | `/api/v1/reports/member/loan-ledger` | Get member loan ledger |
| `GET` | `/api/v1/reports/member/profile/{memberNo}` | Get member profile |
| `POST` | `/api/v1/reports/member/statement` | Get member statement |
| `GET` | `/api/v1/reports/offices` | Get office list |
| `GET` | `/api/v1/reports/passbook-printing` | Get passbook printing data |
| `POST` | `/api/v1/reports/passbook-reset` | Reset passbook print tracking for a member |
| `POST` | `/api/v1/reports/passbook-update-tracking` | Update passbook tracking after print |
| `GET` | `/api/v1/reports/profit-loss` | Get Profit & Loss for a period |
| `POST` | `/api/v1/reports/rd/statement` | Get RD statement |
| `GET` | `/api/v1/reports/recovery-details` | Get recovery details |
| `GET` | `/api/v1/reports/recurring-details` | Get recurring details |
| `POST` | `/api/v1/reports/saving/statement` | Get saving statement |
| `GET` | `/api/v1/reports/schedule` | Get all report schedules |
| `POST` | `/api/v1/reports/schedule` | Create or update report schedule |
| `GET` | `/api/v1/reports/schedule/{id}` | Get report schedule details |
| `POST` | `/api/v1/reports/schedule/execute` | Execute report schedule |
| `GET` | `/api/v1/reports/share-certificate` | Get share certificate |
| `GET` | `/api/v1/reports/share-warrant` | Get share warrant |
| `GET` | `/api/v1/reports/surety-register` | Get surety register |
| `GET` | `/api/v1/reports/voters-list` | Get voters list |
| `GET` | `/api/v1/reports/wings` | Get wing list |
| `GET` | `/api/v1/reports/yearly-member-statement` | Get yearly member statement |

## Reports - Demand List

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/transactions/reports/demand-list/generate` | Generate detailed Members Demand List |

## Role Management

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/admin/roles/defaults` | Update default rights for a user level |
| `GET` | `/api/v1/admin/roles/defaults/{levelId}` | Get default rights for a user level |
| `GET` | `/api/v1/admin/roles/levels` | Get all user levels |
| `POST` | `/api/v1/admin/roles/levels` | Create a user level (ES-961) |
| `GET` | `/api/v1/admin/roles/menus` | Get all menu items |

## Search

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/search/global` | Global search across all data types |
| `GET` | `/api/v1/search/suggestions` | Get search suggestions |

## Society Calculator

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/society-calculator/{kind}` | Other calculators: closure, penalty, sb/fd/rd interest, eligibility, consolidation, re-agreement, dividend, insurance, saakh (read only) |
| `POST` | `/api/v1/society-calculator/loan-emi` | Society-method loan EMI: slot, delay interest, constant EMI, schedule (read only) |
| `GET` | `/api/v1/society-calculator/rules` | Live Business Rules (rates, grace, penalty, slot window, rounding) used by the calculator |

## Society Calendar

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/society-calendar` | Add an event |
| `DELETE` | `/api/v1/society-calendar/{id}` | Delete an event |
| `PUT` | `/api/v1/society-calendar/{id}` | Change an event |
| `GET` | `/api/v1/society-calendar/access` | What the signed-in user may do, and the allowed choices |
| `GET` | `/api/v1/society-calendar/holidays` | Holiday list for a year (staff view) |
| `GET` | `/api/v1/society-calendar/manage` | All events of a year, every audience (administrators) |
| `GET` | `/api/v1/society-calendar/month` | Events touching one month (staff view) |
| `GET` | `/api/v1/society-calendar/upcoming` | Events starting in the next N days (staff view) |

## Staff app

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/staff-app/alerts` | ES-1275: open system alerts |
| `GET` | `/api/v1/staff-app/calendar/holidays` | _no description_ |
| `GET` | `/api/v1/staff-app/calendar/month` | _no description_ |
| `GET` | `/api/v1/staff-app/calendar/upcoming` | _no description_ |
| `GET` | `/api/v1/staff-app/figures` | ES-1278: the society's figures, as on the desktop dashboard |
| `GET` | `/api/v1/staff-app/insurance` | ES-1277: group insurance by year |
| `GET` | `/api/v1/staff-app/members` | Find a member by number or name: at most 8, number and name only |
| `GET` | `/api/v1/staff-app/members/{memberNo}` | Running loans, RD and shares of one member, without private details |
| `GET` | `/api/v1/staff-app/members/{memberNo}/eligibility` | ES-1273: loan eligibility, the same check as on the desktop. amount=0 asks for the limit |
| `GET` | `/api/v1/staff-app/members/{memberNo}/ledger` | ES-1274: a member's statement, at most 12 months |
| `GET` | `/api/v1/staff-app/members/{memberNo}/saakh` | ES-1273: Saakh score |
| `GET` | `/api/v1/staff-app/members/{memberNo}/status` | ES-1274: active, and the retirement date |
| `GET` | `/api/v1/staff-app/notices` | ES-1275: the notice board and the person's own notes |
| `GET` | `/api/v1/staff-app/reports` | _no description_ |
| `POST` | `/api/v1/staff-app/reports` | Report a problem; the same clientRef gives the first ticket back |
| `GET` | `/api/v1/staff-app/reports/{id}/history` | _no description_ |
| `GET` | `/api/v1/staff-app/retiring` | ES-1276: members who retire soon or have retired |
| `GET` | `/api/v1/staff-app/rules` | Live Business Rules, the same as society-calculator/rules |

## Staff App

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/staff-app/hello` | Which server this is, and which app versions it accepts |
| `POST` | `/api/v1/staff-app/pair` | Approve this phone with a one-time code |

## Staff Phones

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/staff-phones` | Approved and blocked phones |
| `DELETE` | `/api/v1/staff-phones/{id}` | Remove one phone. It needs a new code to come back. |
| `POST` | `/api/v1/staff-phones/{id}/block` | Block one phone. The user stays signed in on the desktop. |
| `GET` | `/api/v1/staff-phones/certificate` | Certificate request with its fingerprint, and the installed certificate with its end date |
| `POST` | `/api/v1/staff-phones/certificate/install` | Install the certificate signed by Kova |
| `POST` | `/api/v1/staff-phones/certificate/request` | Make this server's key and certificate request |
| `POST` | `/api/v1/staff-phones/codes` | One-time code to approve a phone of one user. Shown once. |
| `GET` | `/api/v1/staff-phones/history` | Who opened which member on a phone, newest first. Read only. |
| `GET` | `/api/v1/staff-phones/settings` | ES-1267: settings of the phone app |
| `PUT` | `/api/v1/staff-phones/settings` | ES-1267: how often the phone app asks for the PIN or fingerprint |
| `GET` | `/api/v1/staff-phones/users` | Staff users a phone can be approved for |

## Support Queries

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/support-queries` | Raise a query (optional screenshot); saved, then sent to Jira + Telegram |
| `GET` | `/api/v1/support-queries/{id}` | _no description_ |
| `GET` | `/api/v1/support-queries/{id}/history` | _no description_ |
| `POST` | `/api/v1/support-queries/{id}/retry` | _no description_ |
| `GET` | `/api/v1/support-queries/admin/all` | _no description_ |
| `GET` | `/api/v1/support-queries/mine` | _no description_ |

## Support Queries (before login)

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/support-public` | Raise a support query without being signed in (login page / locked license); text only |

## System Configuration

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/config/business-rules` | Get all business rules in a flat structure |
| `POST` | `/api/v1/admin/config/business-rules/bulk` | Update multiple business rules at once |
| `GET` | `/api/v1/admin/config/deposit-slabs` | Get all deposit slabs |
| `POST` | `/api/v1/admin/config/deposit-slabs` | Create deposit slab |
| `DELETE` | `/api/v1/admin/config/deposit-slabs/{id}` | Delete deposit slab |
| `GET` | `/api/v1/admin/config/deposit-slabs/{id}` | Get deposit slab by ID |
| `PUT` | `/api/v1/admin/config/deposit-slabs/{id}` | Update deposit slab |
| `POST` | `/api/v1/admin/config/deposit-slabs/bulk` | Replace all deposit/loan slabs of a type (atomic delete + insert) |
| `GET` | `/api/v1/admin/config/interest-rates` | Get all interest rates |
| `POST` | `/api/v1/admin/config/interest-rates` | Create interest rate |
| `DELETE` | `/api/v1/admin/config/interest-rates/{id}` | Delete interest rate |
| `GET` | `/api/v1/admin/config/interest-rates/{id}` | Get interest rate by ID |
| `PUT` | `/api/v1/admin/config/interest-rates/{id}` | Update interest rate |
| `GET` | `/api/v1/admin/config/system` | Get all system configurations |
| `POST` | `/api/v1/admin/config/system` | Create system configuration |
| `DELETE` | `/api/v1/admin/config/system/{id}` | Delete system configuration |
| `GET` | `/api/v1/admin/config/system/{id}` | Get system configuration by ID |
| `PUT` | `/api/v1/admin/config/system/{id}` | Update system configuration |
| `POST` | `/api/v1/admin/config/system/initialize` | Initialize default system configurations |
| `GET` | `/api/v1/admin/config/system/key/{key}` | Get system configuration by key |

## System Update

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/system-update/apply` | Apply the staged release: backup, replace files, migrate, restart, verify (rolls back on failure) |
| `DELETE` | `/api/v1/system-update/pending` | Discard the staged release |
| `GET` | `/api/v1/system-update/remote/check` | Ask GitHub whether a newer published backend release exists |
| `POST` | `/api/v1/system-update/remote/download` | Download the newest release from GitHub (background), then stage it like an upload |
| `GET` | `/api/v1/system-update/remote/progress` | Progress of the running download |
| `GET` | `/api/v1/system-update/status` | Installed version, whether self-update is possible, waiting release, last update result |
| `POST` | `/api/v1/system-update/upload` | Upload a backend release zip. Validated and staged; nothing is changed yet. |

## Transaction - Demand Generation

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/transactions/demand-generation/generate` | Generate demand specifically for a period |
| `POST` | `/api/v1/transactions/demand-generation/import-preview` | Preview demand list import from a real uploaded Excel/CSV file |
| `POST` | `/api/v1/transactions/demand-generation/import-process` | Save previously-previewed demand import rows for the selected month/year |

## Transaction - Ledger Posting

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/transactions/ledger-posting/post` | Post updates to General Ledger |
| `GET` | `/api/v1/transactions/ledger-posting/summary` | Get ledger posting summary for a period |

## Transaction - Short Recovery

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/transactions/short-recovery` | Get all short recoveries |
| `POST` | `/api/v1/transactions/short-recovery/adjust` | Adjust a short recovery |

## Transactions

| Method | Path | What it does |
| --- | --- | --- |
| `POST` | `/api/v1/transactions/loan-voucher` | Generate a loan disbursement voucher |
| `POST` | `/api/v1/transactions/pass/{voucherNo}` | Pass transaction - final posting to ledger and cashbook |
| `POST` | `/api/v1/transactions/reverse/{voucherNo}` | Reverse a posted transaction |
| `POST` | `/api/v1/transactions/voucher` | Create a generic voucher (Payment/Receipt/Journal) |
| `DELETE` | `/api/v1/transactions/voucher/{voucherNo}` | Reject a pending voucher (ES-635): kept as REJECTED with who/when/why, staged lines removed, nothing posted |
| `GET` | `/api/v1/transactions/voucher/{voucherNo}` | Get voucher details by number |
| `GET` | `/api/v1/transactions/vouchers/pending` | Get all pending vouchers |
| `GET` | `/api/v1/transactions/vouchers/rejected` | Vouchers rejected in Pass Transactions (ES-635), newest first |

## Two-factor authentication

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/auth/2fa/access` | _no description_ |
| `POST` | `/api/v1/auth/2fa/admin/reset-loan/{userid}` | _no description_ |
| `POST` | `/api/v1/auth/2fa/admin/reset/{userid}` | _no description_ |
| `POST` | `/api/v1/auth/2fa/admin/unlock/{userid}` | _no description_ |
| `GET` | `/api/v1/auth/2fa/admin/users` | _no description_ |
| `PUT` | `/api/v1/auth/2fa/approvers` | _no description_ |
| `GET` | `/api/v1/auth/2fa/audit` | _no description_ |
| `POST` | `/api/v1/auth/2fa/devices/forget` | _no description_ |
| `POST` | `/api/v1/auth/2fa/disable` | _no description_ |
| `POST` | `/api/v1/auth/2fa/enroll/begin` | _no description_ |
| `POST` | `/api/v1/auth/2fa/enroll/confirm` | _no description_ |
| `GET` | `/api/v1/auth/2fa/forgot/methods` | _no description_ |
| `POST` | `/api/v1/auth/2fa/forgot/reset` | _no description_ |
| `POST` | `/api/v1/auth/2fa/forgot/verify` | _no description_ |
| `GET` | `/api/v1/auth/2fa/guards` | _no description_ |
| `PUT` | `/api/v1/auth/2fa/guards` | _no description_ |
| `POST` | `/api/v1/auth/2fa/loan/disable` | _no description_ |
| `POST` | `/api/v1/auth/2fa/loan/enroll/begin` | _no description_ |
| `POST` | `/api/v1/auth/2fa/loan/enroll/confirm` | _no description_ |
| `POST` | `/api/v1/auth/2fa/login/enroll/begin` | _no description_ |
| `POST` | `/api/v1/auth/2fa/login/enroll/confirm` | _no description_ |
| `POST` | `/api/v1/auth/2fa/login/verify` | _no description_ |
| `PUT` | `/api/v1/auth/2fa/prefs` | _no description_ |
| `POST` | `/api/v1/auth/2fa/recovery/regenerate` | _no description_ |
| `GET` | `/api/v1/auth/2fa/settings` | _no description_ |
| `PUT` | `/api/v1/auth/2fa/settings` | _no description_ |
| `GET` | `/api/v1/auth/2fa/status` | _no description_ |
| `PUT` | `/api/v1/auth/2fa/users/{userid}/require` | _no description_ |

## User Management

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/admin/users` | Get all users with pagination and filtering |
| `POST` | `/api/v1/admin/users` | Create a new user |
| `DELETE` | `/api/v1/admin/users/{id}` | Delete user |
| `GET` | `/api/v1/admin/users/{id}` | Get user by ID |
| `PUT` | `/api/v1/admin/users/{id}` | Update user information |
| `GET` | `/api/v1/admin/users/{id}/activities` | Get user activities |
| `POST` | `/api/v1/admin/users/{id}/activities` | Log user activity |
| `GET` | `/api/v1/admin/users/{id}/login-history` | Get a user login/logout history (audit trail) |
| `GET` | `/api/v1/admin/users/{id}/menu-rights` | One user's window rights: granted, level defaults and every window (ES-645) |
| `PUT` | `/api/v1/admin/users/{id}/menu-rights` | Set one user's own window rights (ES-645) |
| `PUT` | `/api/v1/admin/users/{id}/password` | Change user password (admin) |
| `PUT` | `/api/v1/admin/users/{id}/role` | Update user role and permissions |
| `GET` | `/api/v1/admin/users/active-sessions/analytics` | Sign-in analytics over the last N days (Logout User, Analytics) |
| `GET` | `/api/v1/admin/users/active-sessions/live` | Every enabled user as a card, live ones first (Logout User, Live users) |
| `GET` | `/api/v1/admin/users/active-sessions/matrix` | Get all active user sessions |
| `POST` | `/api/v1/admin/users/active-sessions/terminate` | Force logout a user session (Admin) |
| `GET` | `/api/v1/admin/users/activities` | Get all user activities |
| `GET` | `/api/v1/admin/users/roles/permissions` | Get role permissions mapping |

## Utilities

| Method | Path | What it does |
| --- | --- | --- |
| `GET` | `/api/v1/utilities` | _no description_ |
| `GET` | `/api/v1/utilities/balance/account/{accountType}/{accountId}` | Get account balance |
| `GET` | `/api/v1/utilities/balance/member/{memberId}` | Get member balance inquiry |
| `GET` | `/api/v1/utilities/balance/member/{memberId}/accounts` | Get all account balances for a member |
| `GET` | `/api/v1/utilities/balance/member/{memberId}/realtime` | Get real-time member balance |
| `GET` | `/api/v1/utilities/business-rules` | Get current business rules from busrules table |
| `POST` | `/api/v1/utilities/business-rules` | Save business rules to busrules table |
| `GET` | `/api/v1/utilities/calculator/loan-rates` | Get current loan interest rates from business rules |
| `GET` | `/api/v1/utilities/calculator/member-eligibility` | Check loan eligibility for a member |
| `GET` | `/api/v1/utilities/data-consistency/check` | Run comprehensive data consistency checks |
| `POST` | `/api/v1/utilities/data-correction/auto-fix` | Auto-fix consistency issues |
| `POST` | `/api/v1/utilities/data-correction/balance-discrepancies` | Correct balance discrepancies |
| `POST` | `/api/v1/utilities/data-correction/fix-integrity` | Fix data integrity issues |
| `POST` | `/api/v1/utilities/data-correction/orphaned-records` | Fix orphaned records |
| `POST` | `/api/v1/utilities/data-correction/recalculate-balances` | Recalculate all balances |
| `POST` | `/api/v1/utilities/data-correction/remove-duplicates` | Remove duplicate records |
| `GET` | `/api/v1/utilities/demand-print-order` | Get demand print order configuration |
| `POST` | `/api/v1/utilities/demand-print-order` | Save demand print order configuration |
| `GET` | `/api/v1/utilities/deposit-loan-slabs` | Get deposit/loan interest slabs from fdrd_slab_details |
| `POST` | `/api/v1/utilities/deposit-loan-slabs` | Save deposit/loan interest slabs to fdrd_slab_details |
| `POST` | `/api/v1/utilities/dividend/pay` | Process dividend payment — DR L1024, update dividend_master |
| `GET` | `/api/v1/utilities/dividend/pending` | Get pending dividends for a member |
| `GET` | `/api/v1/utilities/divisions` | Get all divisions from division_master |
| `GET` | `/api/v1/utilities/fd-accounts/member` | Get active FD accounts for a member |
| `POST` | `/api/v1/utilities/fd-interest/post` | Post FD interest voucher — CR A003/FD, vchr_type=J |
| `GET` | `/api/v1/utilities/fd-rd-sb/accounts` | Get FD/RD/SB accounts for a member |
| `POST` | `/api/v1/utilities/fd-rd-sb/entry` | Save FD/RD/SB ledger entry |
| `POST` | `/api/v1/utilities/fd-receipt` | Create FD receipt — inserts into fdmaster + ledger (CR A003/FD) |
| `GET` | `/api/v1/utilities/financial-year/current` | Get the current (latest) financial year |
| `POST` | `/api/v1/utilities/financial-year/transfer-entries` | Transfer entries for financial year closing |
| `GET` | `/api/v1/utilities/financial-years` | Get distinct financial years from yearend table |
| `GET` | `/api/v1/utilities/head-balance/{code}` | Get the running ledger balance for an account head (e.g. a bank/cash account) |
| `GET` | `/api/v1/utilities/head-master` | Get all account heads from headmaster with balance sheet data |
| `POST` | `/api/v1/utilities/head-master` | Add or update an account head in headmaster |
| `DELETE` | `/api/v1/utilities/head-master/{code}` | Delete an account head (blocked if it has children or ledger postings) |
| `POST` | `/api/v1/utilities/head-master/rebuild-tree` | Build Tree: refresh the stored head balances (balancesheet) from the ledger |
| `GET` | `/api/v1/utilities/head-opening-balance` | Get head opening balances for a financial year |
| `POST` | `/api/v1/utilities/head-opening-balance` | Save head opening balances for a financial year |
| `POST` | `/api/v1/utilities/head-opening-balance/apply/{yearcode}` | Apply year opening balances to headmaster.op_bal |
| `GET` | `/api/v1/utilities/health/alerts` | Get active health alerts |
| `POST` | `/api/v1/utilities/health/alerts/{alertId}/resolve` | Resolve a health alert |
| `GET` | `/api/v1/utilities/health/alerts/all` | Get all health alerts |
| `GET` | `/api/v1/utilities/health/diagnostics` | Run comprehensive system diagnostics |
| `GET` | `/api/v1/utilities/health/history` | Get system health history |
| `GET` | `/api/v1/utilities/health/performance` | Get performance metrics |
| `GET` | `/api/v1/utilities/health/status` | Get current system health status |
| `POST` | `/api/v1/utilities/loan/entry` | Save loan entry to loan_master and suretymaster |
| `GET` | `/api/v1/utilities/member/balance` | Get member balance information |
| `POST` | `/api/v1/utilities/payment-voucher` | Stage a payment voucher (pending pass); it reaches the ledger when passed in Pass Transactions |
| `GET` | `/api/v1/utilities/payment-voucher/{voucherNo}` | One unsigned payment voucher: member, heads and amounts |
| `POST` | `/api/v1/utilities/payment-voucher/save` | Voucher Payment Save: choose cash / bank, adds the balancing line; the voucher can then be passed in Pass Transactions |
| `GET` | `/api/v1/utilities/payment-vouchers/unsigned` | Voucher Payment drop-down: payment vouchers waiting to be completed in Voucher Payment |
| `GET` | `/api/v1/utilities/posting-date` | The date a window puts on its entries now (its Date setting: Day-End working date, or the real date) |
| `GET` | `/api/v1/utilities/preferences` | Get current user UI preferences |
| `PATCH` | `/api/v1/utilities/preferences` | Update user UI preferences |
| `GET` | `/api/v1/utilities/rd-accounts/holders` | List members who have at least one active RD account (for Premature Information dropdown) |
| `POST` | `/api/v1/utilities/receipt` | Stage a receipt (pending pass): CR rows + DR cash/bank; it reaches the ledger when passed in Pass Transactions |
| `POST` | `/api/v1/utilities/receipt-voucher` | Save receipt voucher to ledger (vchr_type=R, DR CINH + CR rows) |
| `GET` | `/api/v1/utilities/receipt/demand-dues` | ES-27: a member's demand for one month as receipt rows (read-only), for the Demand Receipt window |
| `GET` | `/api/v1/utilities/saving/account/{accountNo}` | Get saving account details and transaction history |
| `POST` | `/api/v1/utilities/saving/transaction` | Save SB transaction to ledger (acc_type=SB) |
| `GET` | `/api/v1/utilities/sb-accounts/holders` | List members who have an SB account (for Premature Information dropdown) |
| `GET` | `/api/v1/utilities/search/deposits` | Search for deposit accounts (RD/FD) by member number |
| `GET` | `/api/v1/utilities/search/global` | Global search across all entities |
| `GET` | `/api/v1/utilities/search/loans` | Search loan accounts with filters |
| `GET` | `/api/v1/utilities/search/members` | Search members with filters |
| `GET` | `/api/v1/utilities/search/sb-accounts` | Search for savings bank accounts by member number |
| `GET` | `/api/v1/utilities/search/transactions` | Search transactions with filters |
| `POST` | `/api/v1/utilities/statement/generate` | Generate account statement |
| `GET` | `/api/v1/utilities/statement/member/{memberId}` | Generate member statement for date range |
| `GET` | `/api/v1/utilities/system-settings/{key}` | Get global system setting |
| `PATCH` | `/api/v1/utilities/system-settings/{key}` | Update global system setting |
| `GET` | `/api/v1/utilities/working-date` | The Day-End working date (the day vouchers are dated on); null when Day-End was never set up |
