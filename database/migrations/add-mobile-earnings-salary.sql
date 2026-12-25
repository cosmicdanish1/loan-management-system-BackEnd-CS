-- Switches of two read-only pages of the member app (ES-1317; app tickets FM-49 and FM-50). Both start OFF.
-- Idempotent and only adds. The server also makes these rows itself at start-up (MemberEarningsService.onModuleInit).
-- No table and no index is needed: the pages read ledger, dividend_master, rd_financial_year_summary and demand_master.
INSERT INTO mobile_feature_flag (key, enabled, description) VALUES
    ('earnings', false, 'What your money earned: dividend and deposit interest'),
    ('salary',   false, 'From your salary: monthly deductions asked and received')
ON CONFLICT (key) DO NOTHING;
