import * as fs from 'fs';
import * as path from 'path';
import { SERVICE_DOMAIN_MAP } from '../../../src/common/logging/logging.config';

const SRC = path.join(__dirname, '../../../src');
// ES-1085: services that change data must have a Logger whose context lands in a domain file
const SERVICES: Array<[string, string]> = [
  ['modules/admin/services/cast-category.service.ts', 'CastCategoryService'],
  ['modules/admin/services/designation.service.ts', 'DesignationService'],
  ['modules/admin/services/wing.service.ts', 'WingService'],
  ['modules/admin/services/certificate-template.service.ts', 'CertificateTemplateService'],
  ['modules/admin/services/passbook-template.service.ts', 'PassbookTemplateService'],
  ['modules/rd/services/rd-lien.service.ts', 'RdLienService'],
  ['modules/rd/services/rd-member-config.service.ts', 'RdMemberConfigService'],
  ['modules/rd/services/rd-balance-events.service.ts', 'RdBalanceEventsService'],
  ['modules/report-head-order/report-head-order.service.ts', 'ReportHeadOrderService'],
  ['modules/onboarding/terms.service.ts', 'TermsService'],
  ['modules/onboarding/onboarding.service.ts', 'OnboardingService'],
  ['modules/mobile/access/session.service.ts', 'SessionService'],
  ['modules/auth/auth-enhanced.service.ts', 'AuthEnhancedService'],
];

describe('ES-1085 services that write now log', () => {
  it.each(SERVICES)('%s has a Logger and a domain file', (file, cls) => {
    const text = fs.readFileSync(path.join(SRC, file), 'utf8');
    expect(text).toMatch(new RegExp(`new Logger\\(${cls}\\.name\\)`));
    expect(SERVICE_DOMAIN_MAP[cls]).toBeTruthy();
  });
});

describe('ES-1085 round 2', () => {
  it('mobile events reach the mobile log file', () => {
    expect(SERVICE_DOMAIN_MAP['MobileAuditService']).toBe('mobile');
    const text = fs.readFileSync(path.join(SRC, 'modules/mobile/audit/mobile-audit.service.ts'), 'utf8');
    expect(text).toMatch(/this\.logger\.(warn|log)\(line\)/);
  });
  it('passbook print tracking logs', () => {
    const text = fs.readFileSync(path.join(SRC, 'modules/report/services-v2/deposit-reports.service.ts'), 'utf8');
    expect(text).toMatch(/new Logger\(DepositReportsService\.name\)/);
  });
});
