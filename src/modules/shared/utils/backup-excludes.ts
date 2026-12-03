/**
 * Tables whose ROWS are left out of every database backup (their structure stays, so a restore still finds them).
 * These are the diagnostic logs the app writes about itself (service_log and its partitions). One of them, the SQL query
 * log, grew to gigabytes and made each nightly backup 15 GB or more; none of it is society data and none of it is needed
 * to restore the books. pg_dump matches the pattern against table names.
 */
export const LOG_TABLES_NO_DATA = 'service_log*';

/** The pg_dump argument for it, written so it is not expanded by a shell. */
export const LOG_TABLES_DUMP_ARG = `--exclude-table-data="${LOG_TABLES_NO_DATA}"`;
