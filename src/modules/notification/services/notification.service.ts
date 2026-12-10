import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, In } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import * as crypto from 'crypto';
import {
    NotificationLog,
    NotificationChannel,
    NotificationStatus,
    NotificationType,
} from '../entities/notification-log.entity';
import { Cron, CronExpression } from '@nestjs/schedule';
import { Member } from '../../member/entities/member.entity';
import * as nodemailer from 'nodemailer';

@Injectable()
export class NotificationService {
    private readonly logger = new Logger(NotificationService.name);
    private emailTransporter: nodemailer.Transporter | null = null;

    constructor(
        @InjectRepository(NotificationLog)
        private readonly notificationRepository: Repository<NotificationLog>,
        @InjectRepository(Member)
        private readonly memberRepository: Repository<Member>,
        private readonly dataSource: DataSource,
        private readonly configService: ConfigService,
    ) {
        this.initEmailTransporter();
    }

    private initEmailTransporter() {
        const host = this.configService.get('SMTP_HOST');
        const user = this.configService.get('SMTP_USER');
        const pass = this.configService.get('SMTP_PASS');
        if (host && user && pass) {
            this.emailTransporter = nodemailer.createTransport({
                host, port: parseInt(this.configService.get('SMTP_PORT') || '587'),
                secure: false, auth: { user, pass },
            });
            this.logger.log('Email transporter initialized');
        } else {
            this.logger.warn('SMTP not configured — email disabled');
        }
    }

    // ── Dedup & Ref helpers ──────────────────────────────────
    private generateDedupeKey(memberNo: string, channel: string, type: string, dateKey: string): string {
        const raw = `${memberNo}|${channel}|${type}|${dateKey}`;
        return crypto.createHash('sha256').update(raw).digest('hex').substring(0, 64);
    }

    private generateMsgRef(): string {
        const ts = Date.now().toString(36).toUpperCase();
        const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
        return `MSG-${ts}-${rand}`;
    }

    // ── Sending methods ──────────────────────────────────────

    private async sendEmail(to: string, subject: string, message: string): Promise<void> {
        if (!this.emailTransporter) throw new Error('SMTP not configured');
        await this.emailTransporter.sendMail({
            from: this.configService.get('SMTP_FROM') || this.configService.get('SMTP_USER'),
            to, subject,
            html: this.buildEmailTemplate(subject, message),
        });
    }

    private async sendSMS(phone: string, message: string): Promise<void> {
        const authKey = this.configService.get('MSG91_AUTH_KEY');
        if (!authKey) throw new Error('MSG91 not configured');
        const res = await fetch('https://control.msg91.com/api/v5/flow/', {
            method: 'POST',
            headers: { authkey: authKey, 'Content-Type': 'application/json' },
            body: JSON.stringify({
                sender: this.configService.get('MSG91_SENDER_ID') || 'FIBECS',
                route: this.configService.get('MSG91_ROUTE') || '4',
                country: '91',
                sms: [{ message, to: [phone.replace(/^\+91/, '')] }],
            }),
        });
        if (!res.ok) throw new Error(`MSG91 ${res.status}: ${await res.text()}`);
    }

    private async sendWhatsApp(phone: string, message: string): Promise<void> {
        const apiKey = this.configService.get('WHATSAPP_API_KEY');
        if (!apiKey) throw new Error('WhatsApp not configured');
        const res = await fetch('https://api.gupshup.io/wa/api/v1/msg', {
            method: 'POST',
            headers: { apikey: apiKey, 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({
                channel: 'whatsapp',
                source: this.configService.get('WHATSAPP_SOURCE') || '',
                destination: this.whatsAppNumber(phone),
                message: JSON.stringify({ type: 'text', text: message }),
                'src.name': this.configService.get('WHATSAPP_APP_NAME') || 'FIBE',
            }),
        });
        if (!res.ok) throw new Error(`Gupshup ${res.status}: ${await res.text()}`);
    }

    /** Digits only; a 10 digit Indian mobile gets 91 in front (also when the mobile number itself starts with 91). */
    private whatsAppNumber(phone: string): string {
        const digits = String(phone ?? '').replace(/\D/g, '').replace(/^0+/, '');
        return digits.length === 10 ? `91${digits}` : digits;
    }

    private escapeHtml(value: string): string {
        return String(value ?? '')
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    private buildEmailTemplate(subject: string, body: string): string {
        // Subject/body come from user-typed manual messages, so escape before embedding in HTML.
        const safeSubject = this.escapeHtml(subject);
        const safeBody = this.escapeHtml(body).replace(/\n/g, '<br>');
        return `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;font-family:Arial,sans-serif;background:#f4f4f7">
<table width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;margin:0 auto;background:#ffffff">
  <tr><td style="background:linear-gradient(135deg,#6366f1,#8b5cf6);padding:24px 32px;text-align:center">
    <h1 style="color:#fff;margin:0;font-size:20px">FIBE Credit Society</h1>
    <p style="color:rgba(255,255,255,0.8);margin:4px 0 0;font-size:12px">Espat Karmchari Co-Operative Credit Society Ltd.</p>
  </td></tr>
  <tr><td style="padding:32px">
    <h2 style="color:#1e293b;font-size:16px;margin:0 0 16px">${safeSubject}</h2>
    <div style="color:#475569;font-size:14px;line-height:1.6">${safeBody}</div>
  </td></tr>
  <tr><td style="padding:20px 32px;background:#f8fafc;border-top:1px solid #e2e8f0;text-align:center">
    <p style="color:#94a3b8;font-size:11px;margin:0">Automated message from FIBE — Paper White Technology</p>
  </td></tr>
</table></body></html>`;
    }

    // ── Send one notification ────────────────────────────────

    async sendNotification(id: number, overrideChannel?: NotificationChannel) {
        const log = await this.notificationRepository.findOne({ where: { id } });
        if (!log) return { success: false, error: 'Not found' };
        if (log.status === NotificationStatus.SENT) return { success: true, logId: id };
        // A cancelled message was withdrawn on purpose; Send / Retry / a batch must not send it after all (ES-430)
        if (log.status === NotificationStatus.CANCELLED) return { success: false, error: 'Message was cancelled' };

        if (overrideChannel && overrideChannel !== log.channel) {
            log.channel = overrideChannel;
        }

        try {
            switch (log.channel) {
                case NotificationChannel.EMAIL:
                    await this.sendEmail(log.recipient, 'FIBE Notification', log.message); break;
                case NotificationChannel.SMS:
                    await this.sendSMS(log.recipient, log.message); break;
                case NotificationChannel.WHATSAPP:
                    await this.sendWhatsApp(log.recipient, log.message); break;
            }
            log.status = NotificationStatus.SENT;
            log.sentAt = new Date();
            await this.notificationRepository.save(log);
            this.logger.log(`[${log.msgRef}] Sent via ${log.channel} to ${log.recipient}`);
            return { success: true, logId: id, msgRef: log.msgRef };
        } catch (error) {
            log.status = NotificationStatus.FAILED;
            log.errorMessage = error.message;
            await this.notificationRepository.save(log);
            this.logger.error(`[${log.msgRef}] FAILED: ${error.message}`);
            return { success: false, error: error.message };
        }
    }

    // ── Batch operations ─────────────────────────────────────

    async sendBatch(ids: number[], overrideChannel?: NotificationChannel) {
        let sent = 0, failed = 0;
        for (const id of ids) {
            const r = await this.sendNotification(id, overrideChannel);
            if (r.success) sent++; else failed++;
        }
        return { sent, failed, total: ids.length };
    }

    async cancelNotifications(ids: number[]) {
        const result = await this.notificationRepository.update(
            { id: In(ids), status: NotificationStatus.PENDING },
            { status: NotificationStatus.CANCELLED },
        );
        // only PENDING rows are cancelled: report how many really were
        return { cancelled: result?.affected ?? 0 };
    }

    // ── Queue with dedup ─────────────────────────────────────

    async queueNotification(data: Partial<NotificationLog> & { dedupeKey?: string }) {
        return (await this.queueInternal(data)).log;
    }

    /** Like queueNotification, but also says whether a new row was really created (false = it was a duplicate). */
    private async queueInternal(data: Partial<NotificationLog> & { dedupeKey?: string }): Promise<{ log: any; created: boolean }> {
        if (data.dedupeKey) {
            const existing = await this.notificationRepository.findOne({
                where: { dedupeKey: data.dedupeKey },
            });
            if (existing) {
                this.logger.debug(`Dedup skip: ${data.dedupeKey}`);
                return { log: existing, created: false };
            }
        }

        const log = this.notificationRepository.create({
            ...data,
            msgRef: this.generateMsgRef(),
            status: NotificationStatus.PENDING,
        });

        try {
            return { log: await this.notificationRepository.save(log), created: true };
        } catch (e) {
            if (e.code === '23505') {
                this.logger.debug(`Dedup constraint skip: ${data.dedupeKey}`);
                return { log: null, created: false };
            }
            throw e;
        }
    }

    // ── Manual queue ─────────────────────────────────────────

    /** ES-360: the member must exist; used by every manual / alert queue call. */
    private async memberContact(memberNo: string): Promise<{ name: string; phone: string; email: string }> {
        const rows = await this.dataSource.query(
            `SELECT TRIM(COALESCE(f_name,'') || ' ' || COALESCE(l_name,'')) AS name, phoneno AS phone, email
               FROM member_master WHERE CAST(mbno AS text) = $1 LIMIT 1`,
            [String(memberNo)],
        );
        if (!rows.length) throw new NotFoundException(`Member ${memberNo} not found.`);
        return { name: rows[0].name || '', phone: String(rows[0].phone ?? '').trim(), email: String(rows[0].email ?? '').trim() };
    }

    /**
     * ES-360: a recipient has to be something the channel can deliver to: a phone number (10-15 digits, optional +,
     * spaces, dashes) for SMS / WhatsApp, an e-mail address for e-mail. Returns the cleaned value.
     */
    private cleanRecipient(channel: NotificationChannel, raw: string): string {
        const value = String(raw ?? '').trim();
        if (channel === NotificationChannel.EMAIL) {
            if (value.length > 100 || !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(value)) {
                throw new BadRequestException('Recipient must be a valid e-mail address (for example name@example.com).');
            }
            return value;
        }
        const digits = value.replace(/\D/g, '');
        if (!/^\+?[0-9\s\-()]+$/.test(value) || digits.length < 10 || digits.length > 15) {
            throw new BadRequestException('Recipient must be a valid phone number with 10 to 15 digits.');
        }
        return value.replace(/[\s\-()]/g, '');
    }

    async sendManualNotification(data: {
        memberNo: string; channel: NotificationChannel;
        message: string; recipient?: string;
    }) {
        const message = String(data.message ?? '').trim();
        const limit = data.channel === NotificationChannel.EMAIL ? 5000 : data.channel === NotificationChannel.WHATSAPP ? 4096 : 1000;
        if (!message) throw new BadRequestException('Message cannot be empty.');
        if (message.length > limit) throw new BadRequestException(`A ${data.channel} message can have at most ${limit} characters (this one has ${message.length}).`);
        const contact = await this.memberContact(data.memberNo);
        // recipient left out: use the member's own number / e-mail on file; none on file: refuse with a clear message
        let recipient = String(data.recipient ?? '').trim();
        if (!recipient) {
            recipient = data.channel === NotificationChannel.EMAIL ? contact.email : contact.phone;
            if (!recipient) {
                throw new BadRequestException(`Member ${data.memberNo} has no ${data.channel === NotificationChannel.EMAIL ? 'e-mail address' : 'phone number'} on file. Enter a recipient.`);
            }
        }
        return this.queueNotification({
            memberNo: data.memberNo, channel: data.channel, message,
            recipient: this.cleanRecipient(data.channel, recipient), type: NotificationType.MANUAL,
        });
    }

    // ── Transaction alert queue ──────────────────────────────

    async queueTransactionAlert(data: {
        memberNo: string; transactionType: string;
        amount: number; recipient?: string; channel?: NotificationChannel;
        /** Voucher / transaction number: the same event sent twice is then sent once. Without it every call is a new alert. */
        reference?: string;
    }) {
        // ES-360: a real amount above 0, a known member, and a recipient the channel can deliver to
        const amount = Number(data.amount);
        if (!Number.isFinite(amount) || amount <= 0 || amount > 99999999.99) {
            throw new BadRequestException('Amount must be a number above 0 and at most 9,99,99,999.99.');
        }
        const contact = await this.memberContact(data.memberNo);
        const name = contact.name || 'Member';
        const channelForAlert = data.channel || NotificationChannel.SMS;
        let phone = String(data.recipient ?? '').trim() || (channelForAlert === NotificationChannel.EMAIL ? contact.email : contact.phone);
        if (phone) phone = this.cleanRecipient(channelForAlert, phone);
        // No number, nothing to send an SMS to: do not queue a message that can only fail later (ES-430)
        if (!String(phone).trim()) {
            this.logger.warn(`No phone number for member ${data.memberNo}: transaction alert not queued`);
            return null;
        }
        const message = `Dear ${name}, your ${data.transactionType} of Rs.${data.amount.toLocaleString('en-IN', { minimumFractionDigits: 2 })} has been processed. — FIBE Credit Society`;
        // (amount above was checked, so it is a plain number here)
        const today = new Date().toISOString().slice(0, 10);

        return this.queueNotification({
            memberNo: data.memberNo,
            channel: data.channel || NotificationChannel.SMS,
            type: NotificationType.TRANSACTION,
            message, recipient: phone,
            // Same type + amount on the same day is NOT the same payment (two deposits of 500). Only an explicit
            // reference identifies an event; otherwise every call gets its own key (ES-430).
            dedupeKey: this.generateDedupeKey(data.memberNo, data.channel || 'SMS', `TXN-${data.reference ?? this.generateMsgRef()}`, today),
        });
    }

    // ── Cron: EMI alerts (queue only) ────────────────────────

    @Cron(CronExpression.EVERY_DAY_AT_8AM)
    async scheduleEmiAlerts() {
        this.logger.log('Generating EMI deficit alerts...');
        try {
            const members = await this.dataSource.query(`
                SELECT CAST(m.mbno AS text) as mbno,
                    TRIM(COALESCE(m.f_name,'') || ' ' || COALESCE(m.l_name,'')) as name,
                    m.phoneno as phone, CAST(dm.balance_for_month AS numeric) as amount
                FROM member_master m
                JOIN demand_master dm ON m.mbno = dm.mbno
                WHERE dm.balance_for_month > 0
                AND dm.demand_for_month = EXTRACT(MONTH FROM CURRENT_DATE)
                AND dm.demand_for_year = EXTRACT(YEAR FROM CURRENT_DATE)
            `);
            const today = new Date().toISOString().slice(0, 10);
            let queued = 0;
            for (const m of members) {
                if (!m.phone) continue;
                const result = await this.queueInternal({
                    memberNo: m.mbno, channel: NotificationChannel.SMS,
                    type: NotificationType.EMI_ALERT,
                    message: `Dear ${m.name}, your EMI has a deficit of Rs.${parseFloat(m.amount).toLocaleString('en-IN', { minimumFractionDigits: 2 })}. Please clear it. — FIBE`,
                    recipient: m.phone,
                    // ES-360: one reminder per member, per month and per deficit amount. The key used the DATE, so the
                    // same deficit was queued again every day (members would get 3 identical SMS in 3 days). A changed
                    // deficit amount is a new message.
                    dedupeKey: this.generateDedupeKey(m.mbno, 'SMS', `EMI_ALERT-${parseFloat(m.amount).toFixed(2)}`, today.slice(0, 7)),
                });
                if (result.created) queued++;
            }
            this.logger.log(`EMI alerts: ${queued} queued, ${members.length - queued} skipped (dedup)`);
            return { queued, total: members.length };
        } catch (e) { this.logger.error(`EMI cron: ${e.message}`); return { queued: 0, error: e.message }; }
    }

    // ── Cron: Deposit maturity alerts (queue only) ───────────

    @Cron('0 9 * * *')
    async scheduleDepositMaturityAlerts() {
        this.logger.log('Generating deposit maturity alerts...');
        try {
            // Real FD/RD accounts live in fdmaster (fdrdflag 'F' = FD, 'R' = RD, status 'C' = closed);
            // the fixed_deposits / recurring_deposits tables are unused demo tables.
            const deposits = await this.dataSource.query(`
                SELECT CAST(f.mbno AS text) as mbno, f.account_number as acc_no,
                    CASE WHEN f.fdrdflag = 'R' THEN 'RD' ELSE 'FD' END as type, f.matdate as mat_date,
                    TRIM(COALESCE(m.f_name,'') || ' ' || COALESCE(m.l_name,'')) as name, m.phoneno as phone
                FROM fdmaster f
                LEFT JOIN member_master m ON m.mbno = f.mbno
                WHERE f.matdate IS NOT NULL
                  AND f.matdate BETWEEN CURRENT_DATE AND CURRENT_DATE + INTERVAL '7 days'
                  AND COALESCE(f.status, '') <> 'C'
            `);
            const today = new Date().toISOString().slice(0, 10);
            let queued = 0;
            for (const d of deposits) {
                if (!d.phone) continue;
                const dt = new Date(d.mat_date).toLocaleDateString('en-IN', { day: '2-digit', month: 'short', year: 'numeric' });
                const result = await this.queueInternal({
                    memberNo: d.mbno, channel: NotificationChannel.SMS,
                    type: NotificationType.MATURITY_ALERT,
                    message: `Dear ${d.name}, your ${d.type} A/c ${d.acc_no} matures on ${dt}. Please visit the office. — FIBE`,
                    recipient: d.phone,
                    dedupeKey: this.generateDedupeKey(d.mbno, 'SMS', `MATURITY-${d.acc_no}`, today),
                });
                if (result.created) queued++;
            }
            this.logger.log(`Maturity alerts: ${queued} queued`);
            return { queued, total: deposits.length };
        } catch (e) { this.logger.error(`Maturity cron: ${e.message}`); return { queued: 0, error: e.message }; }
    }

    // ── Cron: Monthly summaries (queue only) ─────────────────

    @Cron('0 22 28-31 * *')
    async scheduleMonthlySummaries() {
        const today = new Date();
        const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
        if (tomorrow.getMonth() === today.getMonth()) return;
        this.logger.log('Generating monthly summaries...');
        try {
            const members = await this.dataSource.query(`
                SELECT CAST(m.mbno AS text) as mbno,
                    TRIM(COALESCE(m.f_name,'') || ' ' || COALESCE(m.l_name,'')) as name, m.phoneno as phone
                FROM member_master m WHERE m.isactive = 'Y' ORDER BY m.mbno
            `);
            const monthKey = `${today.getFullYear()}-${today.getMonth() + 1}`;
            const monthName = today.toLocaleString('default', { month: 'long', year: 'numeric' });
            for (const m of members) {
                if (!m.phone) continue;
                await this.queueNotification({
                    memberNo: m.mbno, channel: NotificationChannel.SMS,
                    type: NotificationType.MONTHLY_SUMMARY,
                    message: `Dear ${m.name}, your monthly statement for ${monthName} is ready. Visit the office. — FIBE`,
                    recipient: m.phone,
                    dedupeKey: this.generateDedupeKey(m.mbno, 'SMS', 'MONTHLY', monthKey),
                });
            }
        } catch (e) { this.logger.error(`Monthly cron: ${e.message}`); }
    }

    // ── Queries ──────────────────────────────────────────────

    async getHistory(limit = 200, offset = 0) {
        try {
            const rows = await this.dataSource.query(`
                SELECT id, mbno::text as "memberNo", channel, type, message, recipient, status,
                       "errorMessage", "sentAt", metadata, "createdAt", "updatedAt"
                FROM notification_logs
                ORDER BY "createdAt" DESC, id DESC
                LIMIT $1 OFFSET $2
            `, [limit, offset]);
            return rows;
        } catch (e) {
            this.logger.error('getHistory failed:', e);
            return [];
        }
    }

    async getStats() {
        try {
            const [pending, sent, failed] = await Promise.all([
                this.notificationRepository.count({ where: { status: NotificationStatus.PENDING } }),
                this.notificationRepository.count({ where: { status: NotificationStatus.SENT } }),
                this.notificationRepository.count({ where: { status: NotificationStatus.FAILED } }),
            ]);
            // `pendingCount` is what the top-bar notification bell reads; the three totals feed the
            // Communication Center screen.
            return { totalPending: pending, totalSent: sent, totalFailed: failed, pendingCount: pending };
        } catch { return { totalPending: 0, totalSent: 0, totalFailed: 0, pendingCount: 0 }; }
    }

    getChannelStatus() {
        return {
            email: !!this.emailTransporter,
            sms: !!this.configService.get('MSG91_AUTH_KEY'),
            whatsapp: !!this.configService.get('WHATSAPP_API_KEY'),
        };
    }
}
