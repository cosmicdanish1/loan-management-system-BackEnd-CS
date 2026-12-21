/**
 * Kova AI tool registry types (ES-1181).
 *
 * A tool is a READ-ONLY wrapper around an existing GET service. The local model only chooses a tool and fills its
 * parameters; our code checks the user's window right, validates every argument, runs the service and builds the result.
 * The model never sees data it was not given, never calculates money and never writes anything.
 */

export type KovaGroup =
  | 'members'
  | 'statements'
  | 'loans'
  | 'deposits'
  | 'reports'
  | 'demand'
  | 'society'
  | 'help'
  | 'admin';

/** Group descriptions shown to the model in step 1 of the two-step routing (a small model sees few options at a time). */
export const KOVA_GROUPS: Record<KovaGroup, string> = {
  members: 'find a member by name or number',
  statements: 'the ledger, statement or passbook of ONE member (any request that names a member number and asks for a ledger)',
  loans: 'loans of a member, loan dues, defaulters, repayment schedule',
  deposits: 'savings, RD, CD or FD accounts, balances and maturities',
  reports: 'whole-society daily and monthly books: cash book, day book, bank book, trial balance, profit and loss',
  demand: 'demand and recovery lists',
  society: 'dashboard numbers, notices, calendar, financial year',
  help: 'how to use the application, explain an error message, open a window',
  admin: 'users, roles and system status (administrators)',
};

/** Hard cap on rows returned by one tool call (owner decision 2026-12-19). */
export const KOVA_ROW_CAP = 5000;

export interface KovaParam {
  type: 'string' | 'integer' | 'boolean';
  description: string;
  enum?: string[];
  /** a string must match this regular expression (full match is up to the pattern) */
  pattern?: string;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  /**
   * The value must literally appear in what the employee typed (member numbers, names). A small model sometimes
   * invents a parameter the person never said; such a value is treated as missing and the person is asked.
   */
  fromUserText?: boolean;
}

export interface KovaColumn {
  key: string;
  label: string;
}

export interface KovaCallContext {
  userId: number;
  username?: string;
  /** the employee's own words for this request (used for the fromUserText check) */
  userText: string;
  /** the menu actions this person may use; null = unrestricted (administrator). Set by the registry, never by the caller. */
  allowed?: string[] | null;
}

export interface KovaToolOutput {
  title: string;
  columns: KovaColumn[];
  rows: Array<Record<string, unknown>>;
  summary?: string;
  /** windows the screen can offer an Open button for (menu action codes the person may use) */
  openActions?: Array<{ action: string; title: string }>;
  /** big numbers shown above the table (totals, counts) */
  cards?: Array<{ label: string; value: string; tone?: 'good' | 'bad' | 'neutral'; note?: string }>;
  /** a bar or line chart shown above the table */
  chart?: { kind: 'bar' | 'line'; title: string; points: Array<{ label: string; value: number; group?: string }> };
  /** the table compares two periods: the last column is a change and is coloured */
  compare?: boolean;
}

/** Thrown by a tool when a value is needed that the person has not given yet. The registry turns it into a question. */
export class KovaNeedsInput extends Error {
  constructor(public readonly param: string, public readonly question: string) {
    super(question);
  }
}

export interface KovaTool {
  /** snake_case, 3 to 41 characters */
  name: string;
  group: KovaGroup;
  /** one sentence the model reads when it chooses between tools */
  description: string;
  parameters: Record<string, KovaParam>;
  required: string[];
  /** the person needs ANY ONE of these menu actions (same names as @RequireMenuAction); empty = any signed-in user */
  requiredActions: string[];
  /** only the unrestricted administrator may use it (for screens the app limits by role, not by window right) */
  adminOnly?: boolean;
  /** must be the literal true: a tool that is not read-only cannot be registered */
  readOnly: true;
  /** which existing service the tool wraps; only a GET read path is allowed */
  /** GET read path, or POST_READ: a report the app serves through POST only because its filters travel in a body. Still a read: no write call is allowed in the tools folder. */
  source: { service: string; method: string; http: 'GET' | 'POST_READ' };
  run(args: Record<string, any>, ctx: KovaCallContext): Promise<KovaToolOutput>;
}

export type KovaResult =
  | {
      status: 'ok';
      tool: string;
      title: string;
      columns: KovaColumn[];
      rows: Array<Record<string, unknown>>;
      totalRows: number;
      truncated: boolean;
      summary?: string;
      openActions?: Array<{ action: string; title: string }>;
      args: Record<string, unknown>;
      /** the proof shown under the answer: which read-only service the rows came from and when */
      source?: { service: string; method: string; at: string };
      /** how the screen shows it: a sentence for one short row, else a table */
      shape?: 'value' | 'table';
      /** the sentence above the table */
      lead?: string;
      cards?: Array<{ label: string; value: string; tone?: 'good' | 'bad' | 'neutral'; note?: string }>;
      chart?: { kind: 'bar' | 'line'; title: string; points: Array<{ label: string; value: number; group?: string }> };
      compare?: boolean;
      /** set by the controller: the id of the held answer the person can download (CSV, Excel, PDF) for 10 minutes */
      exportId?: string;
    }
  | { status: 'needs_input'; tool: string; missing: Array<{ param: string; question: string }>; args: Record<string, unknown> }
  | { status: 'denied'; tool: string; message: string }
  | { status: 'error'; tool: string; message: string };

/** One row per tool call, for the audit table of ES-1198. Never holds the rows themselves. */
export interface KovaAuditEntry {
  at: string;
  userId: number;
  username?: string;
  tool: string;
  args: Record<string, unknown>;
  status: KovaResult['status'];
  rowCount: number;
  durationMs: number;
  message?: string;
}
