/**
 * Shared layout for alert cards. Messages are written in Telegram's HTML subset (b, i, code, pre);
 * the Discord client converts the same text into an embed, so one layout serves both.
 *
 *   🔴 <b>Title</b>  ·  short context
 *   <b>Label</b>  value          ← fields, one per line
 *   <b>Technical</b>
 *   <pre>error code / message</pre>
 *   <b>In plain English</b>
 *   One or two sentences anyone can read.
 */

/** HTML-escape anything that came from a user, a URL or an error message. */
export const esc = (s: unknown): string =>
    String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export interface CardField {
    label: string;
    /** Already-escaped HTML, or plain text when `raw` is false (default). */
    value: string | number | undefined | null | false;
    /** Render the value as monospace. */
    code?: boolean;
}

export interface CardOptions {
    icon: string;
    title: string;
    /** Small text after the title, e.g. "HTTP 500" or "×12". */
    context?: string;
    fields?: CardField[];
    /** Technical detail (error code, message). Shown in a monospace block. */
    technical?: string;
    /** Plain-English explanation of what went wrong / what it means. */
    plain?: string;
    /** Last line, e.g. an advice or a link. Plain text. */
    note?: string;
}

export function card(o: CardOptions): string {
    const lines: string[] = [`${o.icon} <b>${esc(o.title)}</b>${o.context ? `  ·  ${esc(o.context)}` : ''}`];
    const fields = (o.fields || []).filter((f) => f.value !== undefined && f.value !== null && f.value !== false && String(f.value) !== '');
    if (fields.length) {
        lines.push('');
        for (const f of fields) lines.push(`<b>${esc(f.label)}</b>  ${f.code ? `<code>${esc(f.value)}</code>` : esc(f.value)}`);
    }
    if (o.technical) lines.push('', '<b>Technical</b>', `<pre>${esc(o.technical.replace(/\s+/g, ' ').trim().slice(0, 500))}</pre>`);
    if (o.plain) lines.push('', '<b>In plain English</b>', esc(o.plain));
    if (o.note) lines.push('', `<i>${esc(o.note)}</i>`);
    return lines.join('\n');
}

// ───────────────────────── plain-English explanations ─────────────────────────

const PG: Record<string, string> = {
    '42P01': 'A screen asked the database for a table that does not exist. Usually a database update (migration) has not been applied on this server.',
    '42703': 'A screen asked the database for a column that does not exist. Usually the backend and the database are on different versions.',
    '42883': 'The database was asked to use a function or operator that does not exist or does not fit the data type.',
    '42804': 'The database received a value of the wrong data type for a column.',
    '22P02': 'A value had the wrong format for its field (for example text where a number was expected).',
    '22003': 'A number was too large or too small for the field that should hold it.',
    '22001': 'A text value was longer than the field allows.',
    '22007': 'A date or time value was not in a valid format.',
    '22008': 'A date or time value was out of range.',
    '23502': 'A required field was left empty when saving, so the database refused the record.',
    '23503': 'The record points to another record that does not exist (or is still used elsewhere), so the database refused it.',
    '23505': 'A record with the same unique value already exists, so the database refused the duplicate.',
    '23514': 'The values broke a rule that the database enforces, so the record was refused.',
    '40P01': 'Two operations waited on each other (a deadlock). The database stopped one of them. Retrying usually works.',
    '40001': 'Two operations changed the same data at the same moment. The database stopped one. Retrying usually works.',
    '55P03': 'The record is locked by another operation, so this one gave up waiting.',
    '57014': 'The database query ran too long (or was cancelled) and was stopped.',
    '57P01': 'The database server was shut down while the request was running.',
    '53300': 'The database has no free connections left. Too many requests at once, or connections that were never released.',
    '53100': 'The database server disk is full.',
    '53200': 'The database server ran out of memory.',
    '08000': 'The connection to the database was lost.',
    '08001': 'The backend could not open a connection to the database.',
    '08003': 'The connection to the database was already closed.',
    '08006': 'The connection to the database failed in the middle of the request.',
    '25P02': 'An earlier step in the same operation already failed, so the database refused everything after it.',
    '28P01': 'The database refused the backend\'s password. The database login in the server settings is wrong or was changed.',
    '3D000': 'The database named in the server settings does not exist.',
};

const NODE: Record<string, string> = {
    ECONNRESET: 'The other side closed the network connection suddenly. Often a short network or service hiccup.',
    ECONNREFUSED: 'The connection was refused because nothing is listening there. The service (database or other server) is stopped or the address is wrong.',
    ETIMEDOUT: 'The other side did not answer in time. The network or the service is too slow or unreachable.',
    ENOTFOUND: 'The server name could not be found. Internet / DNS problem or a wrong address.',
    EACCES: 'The server is not allowed to read or write a file or folder.',
    ENOENT: 'A file or folder the server needed does not exist.',
    ENOSPC: 'The disk is full.',
    EMFILE: 'The server has too many files open at once.',
    EPIPE: 'The connection was closed while data was still being sent.',
};

export interface ErrorInfo {
    status?: number;
    /** PostgreSQL SQLSTATE or Node error code, e.g. 42P01 or ECONNRESET. */
    code?: string;
    /** Error class name, e.g. TypeError. */
    name?: string;
    message?: string;
}

/** One or two plain sentences for a backend error. Never throws. */
export function explainError(e: ErrorInfo): string {
    const msg = String(e.message || '');
    if (e.code && PG[e.code]) return PG[e.code];
    if (e.code && NODE[e.code]) return NODE[e.code];
    if (/Cannot read propert(y|ies) of (undefined|null)|is not a function|is not iterable|undefined is not/i.test(msg)) {
        return 'The server code tried to use a value that was empty. This is a program fault, not a data-entry mistake. The request failed; the developer needs the trace id.';
    }
    if (e.name === 'ReferenceError') return 'The server code used something that is not defined. This is a program fault; the developer needs the trace id.';
    if (e.name === 'RangeError') return 'The server code produced a value outside its allowed range (for example a very large number or an invalid date).';
    if (e.name === 'SyntaxError' || /JSON/.test(msg)) return 'The server received or built data that is not valid JSON.';
    if (/timeout|timed out/i.test(msg)) return 'An operation took too long and was stopped.';
    if (/connection terminated|connection.*(lost|closed)|ECONN/i.test(msg)) return 'The connection to the database or another service was lost during the request.';
    if (e.status === 502 || e.status === 503 || e.status === 504) return 'The server (or a service behind it) could not answer right now. It may be starting, overloaded or restarting.';
    if (e.status && e.status >= 500) return 'The server hit a problem it did not expect, so the request failed. Use the trace id below to find the exact line in the server log.';
    return 'Something unexpected happened. Use the trace id (if shown) to find the details in the server log.';
}

/** Plain English for an error reported by the desktop app. */
export function explainClient(message: string): string {
    const m = String(message || '');
    if (/Network Error|Failed to fetch|ERR_NETWORK|ERR_CONNECTION|ECONNREFUSED/i.test(m)) return 'The app on this PC could not reach the backend server. The server is stopped, the network is down, or the server address is wrong.';
    if (/→\s*5\d\d/.test(m)) return 'The backend server answered with an error while this screen was loading or saving. The server\'s own alert (Backend error) has the cause.';
    if (/→\s*401/.test(m)) return 'The user\'s login session ended or was rejected, so the screen could not load data. Signing in again fixes it.';
    if (/→\s*403/.test(m)) return 'The user does not have the right to do this. Check the user\'s rights.';
    if (/→\s*404/.test(m)) return 'The screen asked for something the server does not have. The app and the backend are probably on different versions.';
    if (/→\s*(408|504)|timeout/i.test(m)) return 'The server took too long to answer.';
    if (/ChunkLoadError|Loading chunk|dynamically imported module/i.test(m)) return 'A part of the app could not be loaded. The app was updated while it was open, or the PC lost its connection. Restarting the app fixes it.';
    if (/Cannot read propert(y|ies) of (undefined|null)|is not a function|is not iterable|undefined is not/i.test(m)) return 'A screen tried to use a value that was empty. This is a program fault in the app; the developer needs the screen name and this message.';
    if (/Maximum update depth|Too many re-renders/i.test(m)) return 'A screen got stuck refreshing itself in a loop. This is a program fault in the app.';
    if (/Minified React error|Objects are not valid as a React child/i.test(m)) return 'A screen tried to show data in a form it cannot display. This is a program fault in the app.';
    if (/ResizeObserver/i.test(m)) return 'A harmless browser warning about window resizing. No data is affected.';
    return 'The app on this PC reported an unexpected error. The screen name and message above tell the developer where to look.';
}

/**
 * The line of our own code where an error started (first stack frame inside src/ or dist/),
 * with the folder prefix stripped so no personal paths leave the server.
 */
export function originOf(err: unknown): string | undefined {
    try {
        const stack = String((err as any)?.stack || '');
        for (const line of stack.split('\n')) {
            if (/node_modules|node:internal/.test(line)) continue;
            const m = line.match(/at\s+(?:(.+?)\s+\()?.*?[\\/](?:src|dist)[\\/](.+?):(\d+):\d+\)?\s*$/);
            if (m) return `${m[1] ? `${m[1]} · ` : ''}${m[2].replace(/\\/g, '/')}:${m[3]}`;
        }
    } catch { /* optional */ }
    return undefined;
}

/** Colour of a Discord card from the leading emoji: red problem, amber warning, green good, else the channel colour. */
export function severityOf(html: string): 'red' | 'amber' | 'green' | undefined {
    const first = html.replace(/^<code>\[[^\]]*\]<\/code>\s*/, '').trimStart();
    if (/^(🔴|🚨|❌|💥)/u.test(first)) return 'red';
    if (/^(🐢|⚠️|⏳|🔐)/u.test(first)) return 'amber';
    if (/^(✅|🟢|💾|🚀)/u.test(first)) return 'green';
    return undefined;
}
