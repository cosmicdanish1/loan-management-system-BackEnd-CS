-- "Change my details" in the member app (PRF-03; Mobile Control Center > Changes).
-- Idempotent and only adds. The server also makes this itself at start-up (ChangeRequestService).
-- The request itself is in mobile_request (type = 'CHANGE': NEW = sent, IN_REVIEW = called back, APPROVED = waits for its time,
-- DONE = changed, REJECTED = refused, STOPPED = stopped by the member).
CREATE TABLE IF NOT EXISTS mobile_change (
    request_id     bigint        PRIMARY KEY REFERENCES mobile_request(id) ON DELETE CASCADE,
    mbno           numeric(18,0) NOT NULL,
    request_key    varchar(100)  NOT NULL,       -- Idempotency-Key of the member's POST
    device_id      bigint        NOT NULL,       -- mobile_device.id of the phone that asked; when it loses access the request ends
    what           varchar(10)   NOT NULL,       -- phone, address, nominee
    old_value      varchar(200),                 -- what stood there when the member asked, renewed when staff approve
    old_relation   varchar(25),
    new_value      varchar(120)  NOT NULL,
    new_relation   varchar(25),                  -- only for a nominee
    why            varchar(120),                 -- the member's own words
    called_by      varchar(100),
    called_by_id   integer,                      -- phone and nominee: this person may not approve
    called_at      timestamptz,
    called_phone   varchar(10),
    approved_by    varchar(100),
    approved_by_id integer,
    approved_at    timestamptz,
    paper          boolean       NOT NULL DEFAULT false, -- nominee: the signed form was received
    due_at         timestamptz,                  -- when it takes effect
    problem        varchar(20),                  -- why an approved change came back to staff: CHANGED, RULES, APPROVER
    problem_text   varchar(300),
    reason         varchar(300),                 -- why it was refused; the member reads this
    reason_code    varchar(20),                  -- OFFICE, ACCESS_CHANGED
    UNIQUE (mbno, request_key)
);
INSERT INTO mobile_feature_flag (key, enabled, description) VALUES ('changes', false, 'Change my details (phone, address, nominee)') ON CONFLICT (key) DO NOTHING;
