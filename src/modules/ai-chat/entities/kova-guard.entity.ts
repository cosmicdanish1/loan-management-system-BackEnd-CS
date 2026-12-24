import { Entity, PrimaryGeneratedColumn, PrimaryColumn, Column, CreateDateColumn, Index } from 'typeorm';

/** One refused Kova AI request (prompt injection or a harmful request). The question is masked and short; never the answer. */
@Entity('kova_strikes')
export class KovaStrike {
  @PrimaryGeneratedColumn('increment', { type: 'bigint' })
  id: string;

  @Index('idx_kova_strikes_user')
  @Column({ name: 'user_id', type: 'int' })
  userId: number;

  @Column({ type: 'varchar', length: 100, nullable: true })
  username: string | null;

  @Column({ type: 'varchar', length: 12 })
  kind: string;

  @Column({ type: 'varchar', length: 40 })
  rule: string;

  @Column({ type: 'varchar', length: 200, nullable: true })
  question: string | null;

  /** set when a person with the right switched Kova AI back on: these strikes stop counting */
  @Column({ type: 'boolean', default: false })
  cleared: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}

/** Whether a person may use Kova AI. level: ok | day (until blockedUntil) | permanent. needsDeveloper: only the developer PIN can switch it back on. */
@Entity('kova_access')
export class KovaAccess {
  @PrimaryColumn({ name: 'user_id', type: 'int' })
  userId: number;

  @Column({ type: 'varchar', length: 100, nullable: true })
  username: string | null;

  @Column({ type: 'varchar', length: 10, default: 'ok' })
  level: string;

  @Column({ name: 'blocked_until', type: 'timestamptz', nullable: true })
  blockedUntil: Date | null;

  @Column({ name: 'needs_developer', type: 'boolean', default: false })
  needsDeveloper: boolean;

  @Column({ type: 'int', default: 0 })
  strikes: number;

  @Column({ type: 'varchar', length: 60, nullable: true })
  reason: string | null;

  @Column({ name: 'updated_at', type: 'timestamptz', default: () => 'now()' })
  updatedAt: Date;
}
