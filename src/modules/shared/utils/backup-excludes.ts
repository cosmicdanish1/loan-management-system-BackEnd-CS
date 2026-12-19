/**
 * Tables whose ROWS are left out of every database backup (their structure stays, so a restore still finds them).
 * These are the diagnostic logs the app writes about itself (service_log and its partitions). One of them, the SQL query
 * log, grew to gigabytes and made each nightly backup 15 GB or more; none of it is society data and none of it is needed
 * to restore the books. pg_dump matches the pattern against table names.
 */
export const LOG_TABLES_NO_DATA = 'service_log*';

/** The pg_dump argument for it, written so it is not expanded by a shell. */
export const LOG_TABLES_DUMP_ARG = `--exclude-table-data="${LOG_TABLES_NO_DATA}"`;

/**
 * Kova AI conversation history and chat list (ES-1198) is personal and not needed to restore the books, so its rows are left out of backups
 * unless the Administrator switches "include Kova AI conversations in backups" on. The audit log (kova_audit) is NEVER excluded.
 * The switch lives in the system setting kova_backup_conversations; KovaDataService keeps this flag in step with it.
 */
let keepKovaConversations = false;
export const setKeepKovaConversationsInBackup = (on: boolean): void => { keepKovaConversations = on; };
export const kovaConversationsDumpArg = (): string => (keepKovaConversations ? '' : '--exclude-table-data="kova_conversations" --exclude-table-data="kova_chats"');
