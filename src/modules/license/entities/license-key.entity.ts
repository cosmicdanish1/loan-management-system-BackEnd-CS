import {
  Entity,
  Column,
  PrimaryGeneratedColumn,
  CreateDateColumn,
  UpdateDateColumn,
} from 'typeorm';

export enum LicenseStatus {
  GENERATED = 'generated',
  PENDING = 'pending',
  ACTIVE = 'active',
  EXPIRED = 'expired',
  REVOKED = 'revoked',
}

@Entity('license_keys')
export class LicenseKey {
  @PrimaryGeneratedColumn()
  id: number;

  @Column({ unique: true, length: 200 })
  key: string;

  @Column({ nullable: true, length: 100 })
  customer_name: string;

  @Column({ nullable: true, length: 200 })
  company_name: string;

  @Column({ nullable: true, length: 100 })
  generated_by: string;

  @Column({ nullable: true, type: 'int' })
  duration_months: number;

  @Column({
    type: 'enum',
    enum: LicenseStatus,
    default: LicenseStatus.PENDING,
  })
  status: LicenseStatus;

  @Column({ type: 'timestamp', nullable: true })
  activated_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  expires_at: Date | null;

  @Column({ type: 'timestamp', nullable: true })
  grace_ends_at: Date | null;

  /** Legacy: the PC that typed the key. No longer used for any check (ES-1058). */
  @Column({ nullable: true, length: 255 })
  machine_id: string;

  /** T / S / A / M / C for FLM1 keys, null for older formats */
  @Column({ type: 'varchar', nullable: true, length: 1 })
  license_type: string | null;

  /** Grace days stored in the key (30 for PWT0/PWT1 keys) */
  @Column({ type: 'int', nullable: true })
  grace_days: number | null;

  /** 10-character server ID the key is bound to, null when not bound */
  @Column({ type: 'varchar', nullable: true, length: 10 })
  server_id: string | null;

  @Column({ type: 'timestamp', nullable: true })
  issued_at: Date | null;

  /** Latest date this server has seen while the license was in use; detects the clock being set back */
  @Column({ type: 'timestamp', nullable: true })
  last_seen_at: Date | null;

  @Column({ nullable: true, length: 255 })
  notes: string;

  @CreateDateColumn()
  created_at: Date;

  @UpdateDateColumn()
  updated_at: Date;
}
