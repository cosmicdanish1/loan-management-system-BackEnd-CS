-- Certificates in the member app (DOC-03, DOC-04; Mobile Control Center > Certificates).
-- Idempotent and only adds. The server also makes this table itself at start-up (CertificateRequestService).
-- The request itself is in mobile_request (type = 'CERTIFICATE': NEW = in review, DONE = ready, REJECTED = refused).
CREATE TABLE IF NOT EXISTS mobile_certificate (
    request_id   bigint        PRIMARY KEY REFERENCES mobile_request(id) ON DELETE CASCADE,
    mbno         numeric(18,0) NOT NULL,
    request_key  varchar(100),                 -- Idempotency-Key of the member's POST; empty for a share certificate (made by the office)
    kind         varchar(10)   NOT NULL,       -- share, balance, noDues
    purpose      varchar(10),                  -- school, bank, visa, other
    words        varchar(60),                  -- the member's own words, only for purpose other
    reason       varchar(300),                 -- why it was refused; the member reads this
    pdf          bytea,                        -- the signed and stamped paper, scanned by staff
    pdf_sha256   char(64),
    uploaded_by  varchar(100),
    uploaded_at  timestamptz,
    UNIQUE (mbno, request_key)
);
