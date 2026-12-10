import { Entity, PrimaryGeneratedColumn, Column, Unique, CreateDateColumn, UpdateDateColumn } from 'typeorm';

// ES-899: one preference row per user (unique key added by migration LockDownKeylessTables).
@Entity('user_preferences')
@Unique('UQ_user_preferences_userId', ['userId'])
export class UserPreference {
    @PrimaryGeneratedColumn()
    id: number;

    @Column()
    userId: number;

    @Column({ default: 'light' })
    interfaceMode: 'light' | 'dark' | 'system';

    @Column({ default: '#0ea5e9' }) // Default sky blue (ES-668)
    accentColor: string;

    @Column({ type: 'float', default: 1.0 })
    fontScale: number;

    @Column({ type: 'float', default: 1.0 })
    density: number;

    @Column({ type: 'integer', default: 8 }) // Default 8px
    cornerRadius: number;

    // --- Added Missing Fields ---

    @Column({ default: 'Inter' })
    fontFamily: string;

    @Column({ default: 'solid' })
    backgroundType: 'image' | 'gradient' | 'solid';

    @Column({ default: '#ffffff' })
    backgroundColor1: string;

    @Column({ default: '#000000' })
    backgroundColor2: string;

    @Column({ type: 'text', nullable: true })
    backgroundImage: string;

    @Column({ default: '#1f2937' })
    textColor: string;

    @Column({ default: true })
    notifications: boolean;

    @Column({ default: true })
    syncAcrossWindows: boolean;

    @Column({ default: true })
    soundEffects: boolean;

    @Column({ default: true })
    inactivityLogout: boolean;

    @Column({ default: true })
    showChatbot: boolean;

    @Column({ type: 'integer', default: 60 })
    inactivityTimeoutMinutes: number;

    @CreateDateColumn()
    createdAt: Date;

    @UpdateDateColumn()
    updatedAt: Date;
}
