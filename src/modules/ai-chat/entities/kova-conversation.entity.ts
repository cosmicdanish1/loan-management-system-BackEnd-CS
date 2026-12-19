import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, Index } from 'typeorm';

/**
 * Kova AI conversation history (ES-1198): one row per question. Visible only to the person who asked it, who can delete it.
 * It never holds result rows (no member data tables): only the question and a one-line note about the answer.
 * Kept 90 days. Left out of database backups unless the Administrator switches conversation backup on.
 */
@Entity('kova_conversations')
export class KovaConversation {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;

  @Index('idx_kova_conv_user_time')
  @Column({ name: 'user_id', type: 'int' })
  userId: number;

  @Index('idx_kova_conv_chat')
  @Column({ name: 'chat_id', type: 'uuid', nullable: true })
  chatId: string | null;

  @Column({ type: 'text' })
  question: string;

  /** result | message */
  @Column({ name: 'reply_kind', type: 'varchar', length: 10 })
  replyKind: string;

  @Column({ type: 'varchar', length: 60, nullable: true })
  tool: string | null;

  @Column({ type: 'varchar', length: 20, nullable: true })
  status: string | null;

  /** the model's plain-text reply, the question Kova asked back, or "Title - N rows" for a result */
  @Column({ name: 'reply_text', type: 'text', nullable: true })
  replyText: string | null;

  @Column({ name: 'row_count', type: 'int', default: 0 })
  rowCount: number;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
