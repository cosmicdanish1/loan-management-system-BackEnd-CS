import { Entity, PrimaryGeneratedColumn, Column, Index } from 'typeorm';
import type { SupportStatus } from './support-query.entity';

/** One row each time a ticket's status was first seen (CREATED) or changed in Jira (JIRA). */
@Entity('support_query_status_history')
@Index('idx_support_status_history_query', ['queryId', 'changedAt'])
export class SupportQueryStatusHistory {
    @PrimaryGeneratedColumn()
    id: number;

    @Column({ name: 'query_id', type: 'int' })
    queryId: number;

    @Column({ type: 'varchar', length: 20 })
    status: SupportStatus;

    @Column({ name: 'jira_status_name', type: 'varchar', length: 80, nullable: true })
    jiraStatusName: string | null;

    @Column({ type: 'varchar', length: 10, default: 'JIRA' })
    source: 'CREATED' | 'JIRA';

    @Column({ name: 'changed_at', type: 'timestamptz', default: () => 'now()' })
    changedAt: Date;
}
