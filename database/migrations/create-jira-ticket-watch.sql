-- ES-41: Jira polling. One row per Jira ticket the backend has seen (last status and last comment announced),
-- plus one row with issue_key '__watermark__' whose seen_at is the start of the last successful poll.
CREATE TABLE IF NOT EXISTS jira_ticket_watch (
    issue_key        varchar(40)  PRIMARY KEY,
    status_name      varchar(80),
    last_comment_id  varchar(30),
    seen_at          timestamptz  NOT NULL DEFAULT now()
);
