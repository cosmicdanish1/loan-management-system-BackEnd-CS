import {
  Entity,
  PrimaryColumn,
  Column,
  CreateDateColumn,
  UpdateDateColumn,
  BeforeInsert,
  BeforeUpdate,
} from 'typeorm';
import * as bcrypt from 'bcrypt';

export enum UserRole {
  SYSTEM = 'system',
  ADMIN = 'administrator',
  MANAGER = 'manager',
  BRANCH_MANAGER = 'branch_manager',
  OFFICER = 'officer',
  PASSING_OFFICER = 'passing_officer',
  CLERK = 'clerk',
  AUDITOR = 'auditor',
  CASHIER = 'cashier',
  ACCOUNTANT = 'accountant',
  LOAN_OFFICER = 'loan_officer',
  DATA_OPERATOR = 'data_operator',
  USER = 'user',
}

export enum UserPermission {
  // Member permissions
  CREATE_MEMBER = 'create_member',
  READ_MEMBER = 'read_member',
  UPDATE_MEMBER = 'update_member',
  DELETE_MEMBER = 'delete_member',

  // Loan permissions
  CREATE_LOAN = 'create_loan',
  READ_LOAN = 'read_loan',
  UPDATE_LOAN = 'update_loan',
  DELETE_LOAN = 'delete_loan',
  APPROVE_LOAN = 'approve_loan',

  // Deposit permissions
  CREATE_DEPOSIT = 'create_deposit',
  READ_DEPOSIT = 'read_deposit',
  UPDATE_DEPOSIT = 'update_deposit',
  DELETE_DEPOSIT = 'delete_deposit',

  // Transaction permissions
  CREATE_TRANSACTION = 'create_transaction',
  READ_TRANSACTION = 'read_transaction',
  UPDATE_TRANSACTION = 'update_transaction',
  DELETE_TRANSACTION = 'delete_transaction',

  // Report permissions
  GENERATE_REPORTS = 'generate_reports',
  VIEW_FINANCIAL_REPORTS = 'view_financial_reports',

  // Admin permissions
  MANAGE_USERS = 'manage_users',
  MANAGE_SYSTEM_CONFIG = 'manage_system_config',
  PERFORM_BACKUP = 'perform_backup',
  DAY_END_OPERATIONS = 'day_end_operations',

  // Approver (OTP): may give the authenticator code that authorises sensitive actions (ES-124).
  // Never part of any role's default rights; an administrator grants it per user in the
  // Access Privilege Matrix.
  APPROVE_ACTIONS = 'approve_actions',

  // Manage Two-Factor (other users): may require 2FA for, reset and unlock other (non-administrator)
  // users in the Two-Factor & Approvals window (ES-178). Never a default right.
  MANAGE_TWO_FACTOR = 'manage_two_factor',
}

// ES-899: this used to be @Entity('users'), but no `users` table exists (accounts live in usermaster). It is kept only as the
// shape of req.user plus the UserRole / UserPermission enums, so it is no longer registered as a database entity.
export class User {
  @PrimaryColumn()
  id: number;

  @Column({ unique: true })
  username: string;

  @Column({ unique: true })
  email: string;

  @Column()
  password: string;

  @Column()
  firstName: string;

  @Column()
  lastName: string;

  @Column({
    type: 'varchar',
    default: UserRole.DATA_OPERATOR,
  })
  role: UserRole;

  @Column('simple-array', { nullable: true })
  permissions: UserPermission[];

  // Not persisted — computed per-login by AuthService.getAllowedActions().
  // null means unrestricted (SYSTEM/ADMINISTRATOR bypass), see menu-action-map.ts.
  allowedActions?: string[] | null;

  // Not persisted — mirrors usermaster.pass_transaction_flag ("TRANSACTION AUTH"
  // in Create/Modify Users). Lets PermissionsGuard grant full loan access to a
  // user flagged for transaction authority without needing every granular
  // loan permission individually checked. See PermissionsGuard.
  canPassTransactions?: boolean;

  @Column({ default: true })
  isActive: boolean;

  @Column({ nullable: true })
  avatar: string;

  @Column({ nullable: true })
  lastLoginAt: Date;

  @CreateDateColumn()
  createdAt: Date;

  @UpdateDateColumn()
  updatedAt: Date;

  @BeforeInsert()
  @BeforeUpdate()
  async hashPassword() {
    if (this.password) {
      const saltRounds = 12;
      this.password = await bcrypt.hash(this.password, saltRounds);
    }
  }

  async validatePassword(password: string): Promise<boolean> {
    return bcrypt.compare(password, this.password);
  }

  get fullName(): string {
    return `${this.firstName} ${this.lastName}`;
  }

  hasPermission(permission: UserPermission): boolean {
    return this.permissions?.includes(permission) || false;
  }

  hasAnyPermission(permissions: UserPermission[]): boolean {
    return permissions.some(permission => this.hasPermission(permission));
  }
}
