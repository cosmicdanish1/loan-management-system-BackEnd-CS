/** What a member can ask about. `deposit` is the RD/CD deposit (one and the same in this society). */
export const QUESTION_TOPICS = ['loans', 'savings', 'deposit', 'shares', 'other'] as const;
export type QuestionTopic = (typeof QUESTION_TOPICS)[number];

/** mobile_request.type is the KIND of request. Only questions exist now; "change my details" can add its own kinds later. */
export const KIND_QUESTION = 'QUESTION';

/** The three steps the app shows. In mobile_request they are stored with the words of that table: NEW, IN_REVIEW, DONE. */
export type QuestionStatus = 'SENT' | 'READ' | 'ANSWERED';
export const toStatus = (stored: string): QuestionStatus => (stored === 'DONE' ? 'ANSWERED' : stored === 'IN_REVIEW' ? 'READ' : 'SENT');
export const toStored: Record<QuestionStatus, string> = { SENT: 'NEW', READ: 'IN_REVIEW', ANSWERED: 'DONE' };

export const MEMBER_TEXT_MAX = 500;
export const ANSWER_TEXT_MAX = 1000;

/**
 * Plain text as typed: one kind of line break, no control characters (PostgreSQL refuses NUL), no broken half characters,
 * no blanks around it. Nothing is escaped here: the app and the desktop show it as text, never as HTML.
 */
export const plainText = (v: unknown): unknown =>
  typeof v === 'string'
    ? Buffer.from(v, 'utf8').toString('utf8').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '').trim()
    : v;

/** Opaque cursor: "older than this question". Unlike an offset it stays right when a new question arrives between two pages. */
export const encodeBefore = (id: string): string => Buffer.from(JSON.stringify({ b: id })).toString('base64url');
export const decodeBefore = (cursor?: string): string | null => {
  if (!cursor) return null;
  try {
    const b = String(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')).b);
    return /^\d{1,18}$/.test(b) ? b : null;
  } catch {
    return null;
  }
};
