import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn } from 'typeorm';

/** The right answer an administrator wrote for a disliked question. Used before any tool or model for a similar question. */
@Entity('kova_corrections')
export class KovaCorrection {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ type: 'varchar', length: 300 })
  question: string;

  @Column({ name: 'question_key', type: 'varchar', length: 200 })
  questionKey: string;

  @Column({ type: 'text' })
  answer: string;

  @Column({ name: 'created_by', type: 'varchar', length: 100, nullable: true })
  createdBy: string | null;

  @Column({ type: 'boolean', default: true })
  active: boolean;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;
}
