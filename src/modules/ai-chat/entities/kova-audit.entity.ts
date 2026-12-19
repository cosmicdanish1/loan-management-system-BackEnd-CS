import { Entity, PrimaryGeneratedColumn, Column, Index } from 'typeorm';

/**
 * Kova AI audit log (ES-1198): who ran which read-only tool, with which values, and what came back (status and row count).
 * It never holds the question text or any result rows. Kept 2 years and always included in backups.
 */
@Entity('kova_audit')
export class KovaAudit {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;

  @Index('idx_kova_audit_at')
  @Column({ type: 'timestamptz' })
  at: Date;

  @Column({ name: 'user_id', type: 'int' })
  userId: number;

  @Column({ type: 'varchar', length: 100, nullable: true })
  username: string | null;

  @Column({ type: 'varchar', length: 60 })
  tool: string;

  @Column({ type: 'jsonb', default: () => `'{}'` })
  args: Record<string, unknown>;

  @Column({ type: 'varchar', length: 20 })
  status: string;

  @Column({ name: 'row_count', type: 'int', default: 0 })
  rowCount: number;

  @Column({ name: 'duration_ms', type: 'int', default: 0 })
  durationMs: number;

  @Column({ type: 'text', nullable: true })
  message: string | null;
}
