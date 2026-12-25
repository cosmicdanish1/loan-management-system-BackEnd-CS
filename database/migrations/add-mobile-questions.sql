-- Members' questions to the office (COM-04, Mobile Control Center > Questions).
-- Idempotent and only adds. The server also makes these tables itself at start-up (QuestionService.onModuleInit).
-- The question and its messages are in mobile_request (type = 'QUESTION') and mobile_request_message (create-mobile-tables.sql).

-- What only a question has. Other kinds of request (change my details ...) can get a table of their own later.
CREATE TABLE IF NOT EXISTS mobile_question (
    request_id       bigint       PRIMARY KEY REFERENCES mobile_request(id) ON DELETE CASCADE,
    topic            varchar(20)  NOT NULL,               -- loans, savings, deposit (RD/CD), shares, other
    opened_by        varchar(100),                        -- staff user who opened it (the member sees "Read")
    opened_at        timestamptz,
    seen_message_id  bigint       NOT NULL DEFAULT 0      -- the member has read the answers up to this message
);

-- One row per POST of a member: the same Idempotency-Key never makes a second question or message.
CREATE TABLE IF NOT EXISTS mobile_request_key (
    mbno        numeric(18,0) NOT NULL,
    key         varchar(100)  NOT NULL,
    request_id  bigint        NOT NULL REFERENCES mobile_request(id) ON DELETE CASCADE,
    message_id  bigint        NOT NULL REFERENCES mobile_request_message(id) ON DELETE CASCADE,
    created_at  timestamptz   NOT NULL DEFAULT now(),
    PRIMARY KEY (mbno, key)
);

INSERT INTO mobile_feature_flag (key, enabled, description) VALUES ('requests', false, 'Questions to the office')
ON CONFLICT (key) DO NOTHING;
