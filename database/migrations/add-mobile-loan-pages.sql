-- Switches of three read-only pages of the member app (app tickets FM-40, FM-41 and FM-43). All start OFF.
-- Group insurance and "loans where I am surety" use the switches 'insurance' and 'surety', which exist already.
-- Idempotent and only adds. The server also makes these rows itself at start-up (MemberLoanPagesService.onModuleInit).
-- No table and no index is needed.
INSERT INTO mobile_feature_flag (key, enabled, description) VALUES
    ('closure', false, 'Close a loan early: what it would cost today'),
    ('borrow',  false, 'How much can I borrow'),
    ('papers',  false, 'Loan papers: the member''s copy of a new agreement')
ON CONFLICT (key) DO NOTHING;
