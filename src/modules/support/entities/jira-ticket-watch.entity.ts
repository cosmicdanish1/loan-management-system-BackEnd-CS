import { Entity, PrimaryColumn, Column } from 'typeorm';

/** What the Jira poll already announced for one ticket. The row '__watermark__' holds the start of the last poll. */
@Entity('jira_ticket_watch')
export class JiraTicketWatch {
    @PrimaryColumn({ name: 'issue_key', type: 'varchar', length: 40 })
    issueKey: string;

    @Column({ name: 'status_name', type: 'varchar', length: 80, nullable: true })
    statusName: string | null;

    @Column({ name: 'last_comment_id', type: 'varchar', length: 30, nullable: true })
    lastCommentId: string | null;

    @Column({ name: 'seen_at', type: 'timestamptz', default: () => 'now()' })
    seenAt: Date;
}
