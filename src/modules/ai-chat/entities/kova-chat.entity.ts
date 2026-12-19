import { Entity, PrimaryGeneratedColumn, Column, CreateDateColumn, UpdateDateColumn, Index } from 'typeorm';

/** One Kova AI chat in the person's left-hand list (ES-1198). Owner only, kept 90 days after its last message. */
@Entity('kova_chats')
export class KovaChat {
  @PrimaryGeneratedColumn('uuid')
  id: string;

  @Index('idx_kova_chats_user')
  @Column({ name: 'user_id', type: 'int' })
  userId: number;

  @Column({ type: 'varchar', length: 120 })
  title: string;

  @CreateDateColumn({ name: 'created_at', type: 'timestamptz' })
  createdAt: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'timestamptz' })
  updatedAt: Date;
}
