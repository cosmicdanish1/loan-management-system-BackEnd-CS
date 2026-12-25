// Re-reads that need specific, meaningful query values.
const { req, login, msg } = require('./lib');
const m = '610029800';
const urls = [
  `/utilities/search/members?query=ram&amountFrom=1&amountTo=999999`, `/utilities/search/loans?query=ram`, `/utilities/search/transactions?query=ram&dateFrom=2026-04-01&dateTo=2026-12-25`,
  `/utilities/search/deposits?memberNo=${m}&type=FD`, `/utilities/fd-rd-sb/accounts?memberNo=${m}&type=RD`, `/utilities/posting-date?window=voucher`, `/utilities/balance/account/loan/889376`,
  `/member-ledger/report?memberNo=${m}&headCode=A1001&fromDate=2026-04-01&toDate=2026-12-25`, `/member-ledger/detail-report?memberNo=${m}&fromDate=2026-04-01&toDate=2026-12-25`,
  `/member-ledger/detail-columnar?memberNo=${m}&fromDate=2026-04-01&toDate=2026-12-25`, `/member-ledger/validate-member?memberNo=${m}`, `/member-ledger/member-context?memberNo=${m}`,
  `/cashbook/member/balance?memberCode=${m}`, `/reports/member-balance-range?fromAccountNo=610029800&toAccountNo=610029900`,
  `/reports/yearly-member-statement?fromMemberNo=${m}&toMemberNo=${m}&fromDate=2026-04-01&toDate=2026-12-25`, `/reports/member-loan-detail?memberFrom=${m}&memberTo=${m}`,
  `/reports/share-warrant?memberFrom=${m}&memberTo=${m}`, `/reports/account-closing?accountType=ALL&year=2026&month=11`, `/reports/adhoc-reports?memberNo=${m}`,
  `/admin/mobile/audit?limit=10`, `/admin/mobile/audit`, `/admin/mobile/audit?page=1`, `/member-status/list?category=ready&limit=10`,
  `/reports/dividend-report?financialYear=1&dividendRate=10`, `/dividend/calculation/preview?yearcode=1&dividendRate=10`,
  `/deposits/member/${m}`, `/deposits/member/990042505`, `/members/details/${m}`, `/loans/case/889376`, `/loans/case/889299`, `/loans/surety/889299`,
  `/loans/position/990042483/889376?loantype=RLN`, `/loans/master/889376`, `/loans/member/990042483/master`,
];
(async () => {
  const t = await login('tester');
  for (const u of urls) { const r = await req('get', u, { token: t }); console.log(r.status, u.slice(0, 95), r.status < 300 ? '' : '| ' + msg(r).slice(0, 110)); }
})();
