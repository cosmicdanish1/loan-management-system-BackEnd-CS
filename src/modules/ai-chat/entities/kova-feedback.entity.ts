import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn } from 'typeorm';

/** A like (1) or dislike (-1) on one Kova AI answer. Never holds rows of data; the question is redacted and short. */
@Entity('kova_feedback')
export class KovaFeedback {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;

  @Column({ name: 'user_id', type: 'int' })
  userId: number;

  @Column({ type: 'varchar', length: 100, nullable: true })
  username: string | null;

  /** the answer on the person's screen, so a changed mind updates the same row */
  @Column({ type: 'varchar', length: 80, nullable: true })
  ref: string | null;

  @Column({ type: 'smallint' })
  value: number;

  @Column({ type: 'varchar', length: 40, nullable: true })
  reason: string | null;

  @Column({ type: 'varchar', length: 300, nullable: true })
  comment: string | null;

  @Column({ type: 'varchar', length: 300 })
  question: string;

  @Column({ name: 'question_key', type: 'varchar', length: 200 })
  questionKey: string;

  /** tool = a table or card answer, help = a written answer from the guides, guide = a ready-made checklist or diagram */
  @Column({ type: 'varchar', length: 10 })
  kind: string;

  @Column({ type: 'varchar', length: 60, nullable: true })
  tool: string | null;

  @Column({ name: 'answer_text', type: 'text', nullable: true })
  answerText: string | null;

  @Column({ name: 'answer_key', type: 'text', nullable: true })
  answerKey: string | null;

  /** open = waiting for an administrator, fixed = a correct answer was written, ignored = the dislike was not right */
  @Column({ type: 'varchar', length: 10, default: 'open' })
  status: string;

  @Column({ name: 'resolved_by', type: 'varchar', length: 100, nullable: true })
  resolvedBy: string | null;

  @Column({ name: 'resolved_at', type: 'timestamptz', nullable: true })
  resolvedAt: Date | null;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
