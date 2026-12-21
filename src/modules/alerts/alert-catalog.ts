export type AlertGroup = 'queries' | 'errors' | 'activity' | 'business' | 'ai' | 'digest';

export interface AlertParamDef {
    label: string;
    unit: string;
    default: number;
    min: number;
    max: number;
}

export interface AlertDef {
    key: string;
    group: AlertGroup;
    label: string;
    description: string;
    param?: AlertParamDef;
    /** false = off until an administrator switches it on (default: on). */
    defaultOn?: boolean;
}

export const ALERT_GROUPS: { id: AlertGroup; label: string; description: string }[] = [
    { id: 'queries', label: 'Queries & Jira', description: 'Problems and questions raised from the Support Desk' },
    { id: 'errors', label: 'Errors & Crashes', description: 'Backend errors, slow calls, app errors and system health' },
    { id: 'activity', label: 'Activity', description: 'Who logged in and out, and failed sign-ins' },
    { id: 'business', label: 'Business events', description: 'Day-end, backups and licence' },
    { id: 'ai', label: 'AI assistant', description: 'Kova AI: pauses, engine problems, switches and long jobs. Never contains questions or answers.' },
    { id: 'digest', label: 'Daily digest', description: 'One summary message each morning' },
];

/**
 * Every alert the backend can send. The key is what the code checks (AlertSettingsService.isEnabled)
 * and what the Settings window lists. Everything defaults to ON, which is how the alerts behaved
 * before this catalogue existed. Add an entry here when a new alert is built.
 */
export const ALERT_CATALOG: AlertDef[] = [
    { key: 'query.new', group: 'queries', label: 'New query raised', description: 'A user submitted a query in the Support Desk' },
    { key: 'jira.new', group: 'queries', label: 'New Jira ticket', description: 'A ticket was created directly in Jira (not through the Support Desk)' },
    { key: 'jira.status', group: 'queries', label: 'Jira ticket status changed', description: 'A ticket moved to another status in Jira' },
    { key: 'jira.comment', group: 'queries', label: 'New Jira comment', description: 'Someone commented on a ticket in Jira' },

    { key: 'error.backend', group: 'errors', label: 'Backend errors', description: 'Server errors (grouped; repeats are summarised every 10 min)' },
    {
        key: 'error.slow', group: 'errors', label: 'Slow API calls', description: 'A request took longer than the limit',
        param: { label: 'Slower than', unit: 'seconds', default: 5, min: 1, max: 120 },
    },
    { key: 'error.client', group: 'errors', label: 'Desktop app errors', description: 'Errors reported by the app on a user\'s PC' },
    { key: 'system.started', group: 'errors', label: 'Backend started', description: 'The backend server (re)started' },
    { key: 'system.db', group: 'errors', label: 'Database down / recovered', description: 'The database stopped answering, or came back' },

    { key: 'system.crash', group: 'errors', label: 'Backend restarted unexpectedly', description: 'The backend started and the previous run did not stop cleanly (crash, killed process or power loss)' },
    { key: 'log.size', group: 'errors', label: 'Log folder over its limit', description: 'The logs folder is bigger than LOG_MAX_TOTAL_GB after the hourly clean-up (at most one alert a day)' },
    {
        key: 'health.disk', group: 'errors', label: 'Disk space low', description: 'The drive holding the data, logs or backups is nearly full',
        param: { label: 'Alert below', unit: '% free', default: 15, min: 2, max: 60 },
    },
    {
        key: 'health.memory', group: 'errors', label: 'Memory high', description: 'The backend (or the server PC) has used too much memory for 10 minutes',
        param: { label: 'Alert above', unit: '% used', default: 85, min: 50, max: 99 },
    },
    {
        key: 'health.cpu', group: 'errors', label: 'CPU high', description: 'The backend has kept one CPU core busy for 10 minutes',
        param: { label: 'Alert above', unit: '% of a core', default: 85, min: 30, max: 100 },
    },
    {
        key: 'health.dbconn', group: 'errors', label: 'Database connections nearly full', description: 'Postgres connections are close to its limit',
        param: { label: 'Alert above', unit: '% of limit', default: 80, min: 50, max: 99 },
    },
    {
        key: 'health.slowquery', group: 'errors', label: 'Slow database query', description: 'A database query has been running for a long time',
        param: { label: 'Running longer than', unit: 'seconds', default: 10, min: 2, max: 300 },
    },
    { key: 'update.result', group: 'errors', label: 'Server update result', description: 'A System Update finished, was rolled back or failed' },
    { key: 'client.version', group: 'errors', label: 'App and backend versions do not match', description: 'A PC runs an app that needs a newer backend than this server has' },

    { key: 'login.success', group: 'activity', label: 'Logins', description: 'A user signed in (name, PC, IP and MAC address)' },
    { key: 'logout', group: 'activity', label: 'Logouts', description: 'A user signed out, with session length' },
    {
        key: 'login.failed', group: 'activity', label: 'Failed logins', description: 'Repeated wrong passwords for the same account and PC',
        param: { label: 'Alert after', unit: 'failed attempts', default: 3, min: 1, max: 50 },
    },

    {
        key: 'presence.offline', group: 'activity', label: 'Session ended without logout', description: 'A user\'s app went quiet (closed, crashed or lost the network) without signing out',
        param: { label: 'Silent for', unit: 'minutes', default: 3, min: 1, max: 30 },
    },
    { key: 'presence.online', group: 'activity', label: 'Who is online now', description: 'The list posted when you press "Post to channels" in Settings' },
    { key: 'login.newpc', group: 'activity', label: 'Login from a new PC', description: 'A user signed in from a PC they have not used before' },
    {
        key: 'login.offhours', group: 'activity', label: 'Login outside working hours', description: 'A sign-in late in the evening or at night',
        param: { label: 'Quiet from', unit: 'o\'clock (to 06:00)', default: 21, min: 17, max: 23 },
    },
    {
        key: 'security.probe', group: 'activity', label: 'Many denied requests from one address', description: 'One IP address was refused (401/403) many times: someone may be probing',
        param: { label: 'Alert after', unit: 'denied requests in 10 min', default: 20, min: 5, max: 500 },
    },
    { key: 'admin.critical', group: 'activity', label: 'Critical admin action', description: 'A database restore, or a bulk data correction, was started' },
    { key: 'admin.user', group: 'activity', label: 'User accounts changed', description: 'A user was created, changed (role, enabled/disabled) or deleted' },
    { key: 'admin.rights', group: 'activity', label: 'Rights changed', description: 'Default rights of a user level were changed' },
    { key: 'admin.password', group: 'activity', label: 'Passwords changed', description: 'A user changed their own password, or an administrator reset one' },

    { key: 'easter.complete', group: 'activity', label: 'Easter-egg hunt finished', description: 'A user found every hidden Easter egg' },
    { key: 'dayend.done', group: 'business', label: 'Day-end completed', description: 'The day-end process finished' },
    { key: 'dayend.failed', group: 'business', label: 'Day-end failed', description: 'The day-end process failed and was rolled back' },
    { key: 'backup.ok', group: 'business', label: 'Backup succeeded', description: 'A database backup finished' },
    { key: 'backup.failed', group: 'business', label: 'Backup failed', description: 'A database backup failed' },
    {
        key: 'backup.missing', group: 'business', label: 'No recent backup', description: 'No successful backup for a long time',
        param: { label: 'After', unit: 'hours', default: 26, min: 2, max: 240 },
    },
    { key: 'backup.suspect', group: 'business', label: 'Backup looks wrong', description: 'A backup finished but is empty or much smaller than the previous one' },
    {
        key: 'dayend.overdue', group: 'business', label: 'Day-end not run', description: 'The working date is behind today: day-end has not been run',
        param: { label: 'Behind by', unit: 'days', default: 2, min: 1, max: 30 },
    },
    {
        key: 'ledger.mismatch', group: 'business', label: 'Ledger check failed', description: 'Vouchers of the last 2 days where debit does not equal credit, or a negative savings balance (checked once a day)',
        param: { label: 'Check at', unit: 'o\'clock (0-23)', default: 7, min: 0, max: 23 },
    },
    { key: 'licence.expiry', group: 'business', label: 'Licence expiring', description: 'At 30, 7 and 1 days before expiry, and on expiry' },

    { key: 'ai.paused', group: 'ai', label: 'AI paused itself', description: 'The server was overloaded, so Smart mode switched the AI off (CPU % and time included)' },
    { key: 'ai.resumed', group: 'ai', label: 'AI came back', description: 'The AI switched itself on again after the server calmed down, with how long it was paused' },
    { key: 'ai.engine', group: 'ai', label: 'AI engine stopped or crashed', description: 'The AI engine on the server stopped; also when it gives up after 5 restarts in 10 minutes' },
    { key: 'ai.switch', group: 'ai', label: 'AI switched on or off', description: 'An administrator switched every AI feature on or off (who and when)' },
    { key: 'ai.flag', group: 'ai', label: 'Kova AI request refused', description: 'Someone tried to change the AI\'s rules or asked for something harmful (who, how many strikes, whether the AI is now off for them; never the question)' },
    { key: 'ai.model', group: 'ai', label: 'AI model refused', description: 'The installed model needs more memory than the limit in the AI settings allows' },
    { key: 'ai.job', group: 'ai', label: 'AI install, download or import finished', description: 'The engine install, model download or model import finished or failed' },
    {
        key: 'ai.slow', group: 'ai', label: 'AI slowed down for a long time', description: 'Smart mode has held the AI back for a long time (one message at the start, one at the end)', defaultOn: false,
        param: { label: 'Slowed longer than', unit: 'minutes', default: 10, min: 2, max: 240 },
    },
    { key: 'ai.turnedaway', group: 'ai', label: 'People turned away', description: 'AI questions were refused because the line was full or the wait was too long (one summary per 10 minutes)', defaultOn: false },
    {
        key: 'ai.answers', group: 'ai', label: 'AI answers are slow', description: 'The typical answer took too long over the last hour', defaultOn: false,
        param: { label: 'Typical answer slower than', unit: 'seconds', default: 60, min: 10, max: 600 },
    },
    { key: 'ai.settings', group: 'ai', label: 'AI load settings changed', description: 'An administrator changed a limit in the AI settings (who, which limit, old and new value)', defaultOn: false },

    {
        key: 'digest.daily', group: 'digest', label: 'Daily digest', description: 'Support, health, usage and business summary',
        param: { label: 'Send at', unit: 'o\'clock (0-23)', default: 8, min: 0, max: 23 },
    },
];

export const MASTER_KEY = 'master';

/** Plain on/off settings stored beside the alerts: master, the two destinations, and Jira ticket creation. */
export const EXTRA_KEYS = [MASTER_KEY, 'dest.telegram', 'dest.discord', 'jira.create'];

export const findAlert = (key: string): AlertDef | undefined => ALERT_CATALOG.find((a) => a.key === key);
