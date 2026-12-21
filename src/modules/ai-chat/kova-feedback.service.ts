import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { LessThan, Not, Repository } from 'typeorm';
import { KovaFeedback } from './entities/kova-feedback.entity';
import { KovaCorrection } from './entities/kova-correction.entity';
import { answerKey, maskIdentifiers, questionKey, SAME_ANSWER, SAME_QUESTION, similarity } from './kova-similarity';

export const KOVA_FEEDBACK_DAYS = 365;
export const FEEDBACK_KINDS = ['tool', 'help', 'guide'] as const;
export const FEEDBACK_REASONS = ['wrong_data', 'wrong_answer', 'wrong_report', 'not_helpful', 'too_long', 'other'] as const;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface FeedbackInput { ref?: string; value: number; reason?: string; comment?: string; question: string; kind: string; tool?: string; answerText?: string }

/** What earlier dislikes change for the next similar question. */
export interface FeedbackRules {
  /** the answer an administrator wrote for this kind of question: used instead of any tool or model */
  correction: string | null;
  /** tools that must not be used for this kind of question */
  avoidTools: string[];
  /** shapes of written answers that must not be shown again (see answerKey) */
  avoidAnswers: string[];
}

const NO_RULES: FeedbackRules = { correction: null, avoidTools: [], avoidAnswers: [] };

/**
 * Likes and dislikes on Kova AI answers, and what a dislike changes:
 *  - the person who disliked an answer does not get that same tool or written answer again for a similar question;
 *  - when two different people dislike it, nobody gets it any more;
 *  - an administrator can write the right answer (a correction), which is then used first for that kind of question.
 * A dislike an administrator marks as "not right" is ignored. Feedback never holds rows of data.
 */
@Injectable()
export class KovaFeedbackService {
  private readonly logger = new Logger(KovaFeedbackService.name);

  constructor(
    @InjectRepository(KovaFeedback) private readonly fb: Repository<KovaFeedback>,
    @InjectRepository(KovaCorrection) private readonly fixes: Repository<KovaCorrection>,
  ) {}

  async submit(user: { id: number; username?: string }, dto: FeedbackInput): Promise<{ id: string; value: number }> {
    if (dto?.value !== 1 && dto?.value !== -1) throw new BadRequestException('value must be 1 (like) or -1 (dislike)');
    if (!(FEEDBACK_KINDS as readonly string[]).includes(dto.kind)) throw new BadRequestException('kind must be tool, help or guide');
    if (typeof dto.question !== 'string' || !dto.question.trim()) throw new BadRequestException('question must be a non-empty text');
    const reason = dto.reason && (FEEDBACK_REASONS as readonly string[]).includes(dto.reason) ? dto.reason : null;
    const question = maskIdentifiers(dto.question).replace(/\s+/g, ' ').trim().slice(0, 300);
    const tool = dto.kind === 'tool' && typeof dto.tool === 'string' && /^[a-z][a-z0-9_]{2,59}$/.test(dto.tool) ? dto.tool : null;
    const written = dto.kind !== 'tool' && typeof dto.answerText === 'string' ? maskIdentifiers(dto.answerText).slice(0, 1000) : null;
    const row: Partial<KovaFeedback> = {
      userId: user.id, username: user.username?.slice(0, 100) ?? null,
      ref: typeof dto.ref === 'string' && dto.ref.trim() ? dto.ref.trim().slice(0, 80) : null,
      value: dto.value, reason: dto.value === -1 ? reason : null,
      comment: dto.value === -1 && typeof dto.comment === 'string' && dto.comment.trim() ? maskIdentifiers(dto.comment).replace(/\s+/g, ' ').trim().slice(0, 300) : null,
      question, questionKey: questionKey(question), kind: dto.kind, tool,
      answerText: written, answerKey: written ? answerKey(written) : null,
      status: 'open', resolvedBy: null, resolvedAt: null,
    };
    const existing = row.ref ? await this.fb.findOne({ where: { userId: user.id, ref: row.ref } }) : null;
    const saved = await this.fb.save(existing ? { ...existing, ...row } : this.fb.create(row));
    return { id: String(saved.id), value: dto.value };
  }

  /** The rules the earlier feedback sets for this person asking this question. Never throws: no feedback means no rules. */
  async rulesFor(userId: number, question: string): Promise<FeedbackRules> {
    const key = questionKey(question);
    if (!key) return NO_RULES;
    try {
      const [bad, fixes] = await Promise.all([
        this.fb.find({ where: { value: -1, status: 'open' }, order: { createdAt: 'DESC' }, take: 500 }),
        this.fixes.find({ where: { active: true }, order: { createdAt: 'DESC' }, take: 300 }),
      ]);
      const correction = fixes.find((c) => similarity(c.questionKey, key) >= SAME_QUESTION)?.answer ?? null;
      if (correction) return { correction, avoidTools: [], avoidAnswers: [] };
      const similar = bad.filter((r) => similarity(r.questionKey, key) >= SAME_QUESTION);
      const people = (rows: KovaFeedback[]) => new Set(rows.map((r) => r.userId));
      const avoidTools: string[] = [];
      for (const tool of new Set(similar.filter((r) => r.kind === 'tool' && r.tool).map((r) => r.tool as string))) {
        const rows = similar.filter((r) => r.tool === tool);
        if (rows.some((r) => r.userId === userId) || people(rows).size >= 2) avoidTools.push(tool);
      }
      const avoidAnswers: string[] = [];
      for (const r of similar.filter((x) => x.kind === 'help' && x.answerKey)) {
        const same = similar.filter((x) => x.kind === 'help' && x.answerKey && similarity(x.answerKey, r.answerKey as string) >= SAME_ANSWER);
        if ((same.some((x) => x.userId === userId) || people(same).size >= 2) && !avoidAnswers.includes(r.answerKey as string)) avoidAnswers.push(r.answerKey as string);
      }
      return { correction: null, avoidTools, avoidAnswers };
    } catch (e) {
      this.logger.warn(`Kova feedback rules not read: ${(e as Error).message}`);
      return NO_RULES;
    }
  }

  /** True when a written answer is the same kind of answer as one that was disliked. */
  static repeatsDisliked(answerText: string, avoidAnswers: string[]): boolean {
    const k = answerKey(answerText);
    return avoidAnswers.some((a) => similarity(a, k) >= SAME_ANSWER);
  }

  // ---- administrator ----------------------------------------------------------------------------------------------------------------

  async review(status: 'open' | 'fixed' | 'ignored' = 'open', limit = 100): Promise<Array<KovaFeedback & { similarCount: number }>> {
    const rows = await this.fb.find({ where: { value: -1, status }, order: { createdAt: 'DESC' }, take: Math.min(Math.max(Number(limit) || 100, 1), 300) });
    return rows.map((r) => ({ ...r, similarCount: rows.filter((x) => x.questionKey === r.questionKey).length }));
  }

  async stats(days = 30): Promise<{ likes: number; dislikes: number; open: number; corrections: number }> {
    const since = new Date(Date.now() - days * DAY_MS);
    const rows: Array<{ value: number; n: string }> = await this.fb.query(`SELECT value, count(*) AS n FROM kova_feedback WHERE created_at >= $1 GROUP BY value`, [since]);
    const open = await this.fb.count({ where: { value: -1, status: 'open' } });
    const corrections = await this.fixes.count({ where: { active: true } });
    const n = (v: number) => Number(rows.find((r) => Number(r.value) === v)?.n ?? 0);
    return { likes: n(1), dislikes: n(-1), open, corrections };
  }

  /** The administrator writes the right answer: it is used first for this kind of question, and the matching open dislikes are closed. */
  async fix(id: string, answer: string, admin: string): Promise<{ fixed: number; correctionId: number }> {
    const text = String(answer ?? '').trim();
    if (text.length < 5 || text.length > 2000) throw new BadRequestException('The answer must be 5 to 2000 characters');
    const row = await this.fb.findOne({ where: { id } });
    if (!row) throw new NotFoundException('Feedback not found');
    const made = await this.fixes.save(this.fixes.create({ question: row.question, questionKey: row.questionKey, answer: text, createdBy: admin.slice(0, 100), active: true }));
    const open = await this.fb.find({ where: { value: -1, status: 'open' }, take: 500 });
    const same = open.filter((r) => r.id === row.id || similarity(r.questionKey, row.questionKey) >= SAME_QUESTION);
    for (const r of same) await this.fb.update({ id: r.id }, { status: 'fixed', resolvedBy: admin.slice(0, 100), resolvedAt: new Date() });
    return { fixed: same.length, correctionId: made.id };
  }

  /** The dislike was not right: it stops having any effect. */
  async ignore(id: string, admin: string): Promise<boolean> {
    const res = await this.fb.update({ id, status: 'open' }, { status: 'ignored', resolvedBy: admin.slice(0, 100), resolvedAt: new Date() });
    return (res.affected ?? 0) > 0;
  }

  async corrections(): Promise<KovaCorrection[]> {
    return this.fixes.find({ where: { active: true }, order: { createdAt: 'DESC' }, take: 200 });
  }

  async removeCorrection(id: number): Promise<boolean> {
    const res = await this.fixes.update({ id }, { active: false });
    return (res.affected ?? 0) > 0;
  }

  @Cron('45 3 * * *')
  async cleanup(now = new Date()): Promise<number> {
    const res = await this.fb.delete({ createdAt: LessThan(new Date(now.getTime() - KOVA_FEEDBACK_DAYS * DAY_MS)), status: Not('open') });
    return res.affected ?? 0;
  }
}
