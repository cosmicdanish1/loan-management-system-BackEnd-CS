-- Kova AI tables (ES-1292). The same statements as the TypeORM migrations 1797292800000..1797552000000,
-- which the server update does not run. Safe to run twice.

CREATE TABLE IF NOT EXISTS kova_conversations (
    id bigserial PRIMARY KEY,
    user_id integer NOT NULL,
    question text NOT NULL,
    reply_kind varchar(10) NOT NULL,
    tool varchar(60),
    status varchar(20),
    reply_text text,
    row_count integer NOT NULL DEFAULT 0,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kova_conv_user_time ON kova_conversations (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS kova_audit (
    id bigserial PRIMARY KEY,
    at timestamptz NOT NULL,
    user_id integer NOT NULL,
    username varchar(100),
    tool varchar(60) NOT NULL,
    args jsonb NOT NULL DEFAULT '{}'::jsonb,
    status varchar(20) NOT NULL,
    row_count integer NOT NULL DEFAULT 0,
    duration_ms integer NOT NULL DEFAULT 0,
    message text
);

CREATE INDEX IF NOT EXISTS idx_kova_audit_at ON kova_audit (at DESC);

CREATE TABLE IF NOT EXISTS kova_chats (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id integer NOT NULL,
    title varchar(120) NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kova_chats_user ON kova_chats (user_id, updated_at DESC);

ALTER TABLE kova_conversations ADD COLUMN IF NOT EXISTS chat_id uuid;

CREATE INDEX IF NOT EXISTS idx_kova_conv_chat ON kova_conversations (chat_id, created_at);

CREATE TABLE IF NOT EXISTS kova_feedback (
    id bigserial PRIMARY KEY,
    user_id integer NOT NULL,
    username varchar(100),
    ref varchar(80),
    value smallint NOT NULL,
    reason varchar(40),
    comment varchar(300),
    question varchar(300) NOT NULL,
    question_key varchar(200) NOT NULL,
    kind varchar(10) NOT NULL,
    tool varchar(60),
    answer_text text,
    answer_key text,
    status varchar(10) NOT NULL DEFAULT 'open',
    resolved_by varchar(100),
    resolved_at timestamptz,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE UNIQUE INDEX IF NOT EXISTS uq_kova_feedback_ref ON kova_feedback (user_id, ref) WHERE ref IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_kova_feedback_status ON kova_feedback (status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_kova_feedback_key ON kova_feedback (question_key);

CREATE TABLE IF NOT EXISTS kova_corrections (
    id serial PRIMARY KEY,
    question varchar(300) NOT NULL,
    question_key varchar(200) NOT NULL,
    answer text NOT NULL,
    created_by varchar(100),
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kova_corrections_active ON kova_corrections (active, created_at DESC);

CREATE TABLE IF NOT EXISTS kova_strikes (
    id bigserial PRIMARY KEY,
    user_id integer NOT NULL,
    username varchar(100),
    kind varchar(12) NOT NULL,
    rule varchar(40) NOT NULL,
    question varchar(200),
    cleared boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_kova_strikes_user ON kova_strikes (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS kova_access (
    user_id integer PRIMARY KEY,
    username varchar(100),
    level varchar(10) NOT NULL DEFAULT 'ok',
    blocked_until timestamptz,
    needs_developer boolean NOT NULL DEFAULT false,
    strikes integer NOT NULL DEFAULT 0,
    reason varchar(60),
    updated_at timestamptz NOT NULL DEFAULT now()
);
