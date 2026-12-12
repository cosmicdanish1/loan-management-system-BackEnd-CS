import { Injectable, Logger, NotFoundException, BadRequestException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource } from 'typeorm';
import { Member } from '../entities/member.entity';
import * as fs from 'fs';
import * as path from 'path';

/**
 * Service for handling Member Signature operations
 * Part of Member V2 Module
 */
@Injectable()
export class SignatureService {
    private readonly logger = new Logger(SignatureService.name);

    constructor(
        @InjectRepository(Member)
        private readonly memberRepository: Repository<Member>,
        private readonly dataSource: DataSource,
    ) { }

    /**
     * Save signature file path to member record
     */
    async uploadSignature(memberId: number, filePath: string): Promise<Member> {
        const member = await this.memberRepository.findOne({
            where: { id: memberId },
        });

        if (!member) {
            // If member not found, we should probably delete the uploaded file to avoid orphans
            if (fs.existsSync(filePath)) {
                fs.unlinkSync(filePath);
            }
            throw new NotFoundException(`Member with ID ${memberId} not found`);
        }

        // Delete old signature if exists
        if (member.signatureImagePath) {
            const oldPath = path.join(process.cwd(), member.signatureImagePath);
            if (fs.existsSync(oldPath)) {
                try {
                    fs.unlinkSync(oldPath);
                } catch (error) {
                    this.logger.error(`Failed to delete old signature for member ${memberId}: ${error.message}`);
                }
            }
        }

        // Update member record
        // BUG FIX 3: normalise to a relative forward-slash path so that
        // join(process.cwd(), relativePath) works correctly on serve.
        const relativePath = filePath
            .replace(process.cwd(), '')
            .replace(/\\/g, '/')
            .replace(/^\//, ''); // strip leading slash

        member.signatureImagePath = relativePath;
        return this.memberRepository.save(member);
    }

    /**
     * Delete signature
     */
    async deleteSignature(memberId: number): Promise<void> {
        const member = await this.memberRepository.findOne({
            where: { id: memberId },
        });

        if (!member) {
            throw new NotFoundException(`Member with ID ${memberId} not found`);
        }

        if (member.signatureImagePath) {
            const fullPath = path.join(process.cwd(), member.signatureImagePath);
            if (fs.existsSync(fullPath)) {
                try {
                    fs.unlinkSync(fullPath);
                } catch (error) {
                    this.logger.error(`Failed to delete signature for member ${memberId}: ${error.message}`);
                }
            }
            member.signatureImagePath = null;
            await this.memberRepository.save(member);
        }
    }

    /**
     * Get signature path
     */
    async getSignaturePath(memberId: number): Promise<string | null> {
        const member = await this.memberRepository.findOne({
            where: { id: memberId },
        });

        if (!member) {
            throw new NotFoundException(`Member with ID ${memberId} not found`);
        }

        return member.signatureImagePath;
    }

    // ── member_master (legacy) signature methods ──────────────────────────────

    /**
     * BUG FIX (orphan file leak): multer's diskStorage always writes the file
     * before the controller/service runs, so every uploader must guarantee
     * cleanup on failure. The existence-check SELECT used to be trusted to
     * just return zero rows for an unknown member — but a malformed mbno
     * (e.g. one that doesn't parse as the column's numeric type) makes it
     * *throw* instead, which skipped the "not found" cleanup branch entirely
     * and left the uploaded file on disk forever. Confirmed live: a sanitized
     * non-numeric mbno left a permanent orphan in uploads/signatures/.
     * Every uploader now routes its existence check through this helper so a
     * thrown query also deletes the file before surfacing a clean 400.
     */
    private async requireMemberOrCleanup(mbno: string, filePath: string, selectSql: string): Promise<any[]> {
        let rows: any[];
        try {
            rows = await this.dataSource.query(selectSql, [mbno]);
        } catch (error) {
            if (fs.existsSync(filePath)) { try { fs.unlinkSync(filePath); } catch (_) { /* ignore */ } }
            throw new BadRequestException(`Invalid member number: ${mbno}`);
        }
        if (!rows || rows.length === 0) {
            if (fs.existsSync(filePath)) { try { fs.unlinkSync(filePath); } catch (_) { /* ignore */ } }
            throw new NotFoundException(`Member ${mbno} not found in member_master`);
        }
        return rows;
    }

    /** BUG FIX 1+2: Signatures for legacy members stored in member_master.signature_image_path */
    async uploadSignatureMaster(mbno: string, filePath: string): Promise<void> {
        const rows = await this.requireMemberOrCleanup(
            mbno, filePath, `SELECT mbno, signature_image_path FROM member_master WHERE mbno = $1`,
        );
        const existing = rows[0].signature_image_path;
        // BUG FIX 3: normalise to relative forward-slash path
        const relativePath = filePath
            .replace(process.cwd(), '')
            .replace(/\\/g, '/')
            .replace(/^\//, '');

        // Point the member at the new file FIRST; the old file is deleted only after that worked (ES-403). If the
        // update fails the member keeps the old signature and the new upload is removed again.
        try {
            await this.dataSource.query(
                `UPDATE member_master SET signature_image_path = $1 WHERE mbno = $2`,
                [relativePath, mbno]
            );
        } catch (err) {
            try { fs.unlinkSync(filePath); } catch (_) { /* ignore */ }
            throw err;
        }
        this.removeOldFile(existing, relativePath);
    }

    /** Deletes the file a member used to point at, unless it is the file they point at now. */
    private removeOldFile(existing: string | null | undefined, current: string): void {
        if (!existing || existing === current) return;
        const oldFull = path.join(process.cwd(), existing);
        if (fs.existsSync(oldFull)) {
            try { fs.unlinkSync(oldFull); } catch (_) { /* ignore */ }
        }
    }

    async deleteSignatureMaster(mbno: string): Promise<void> {
        const rows = await this.dataSource.query(
            `SELECT signature_image_path FROM member_master WHERE mbno = $1`, [mbno]
        );
        if (!rows || rows.length === 0) {
            throw new NotFoundException(`Member ${mbno} not found in member_master`);
        }
        const sigPath = rows[0].signature_image_path;
        if (sigPath) {
            const fullPath = path.join(process.cwd(), sigPath);
            if (fs.existsSync(fullPath)) {
                try { fs.unlinkSync(fullPath); } catch (_) { /* ignore */ }
            }
            await this.dataSource.query(
                `UPDATE member_master SET signature_image_path = NULL WHERE mbno = $1`, [mbno]
            );
        }
        // The migrated legacy signature (Bank_Signature) is the member's signature too: Purge removes it as well,
        // otherwise a purged signature would show up again from the legacy copy.
        await this.dataSource.query(`DELETE FROM bank_signature WHERE btrim(account_number) = $1`, [String(mbno).trim()]);
    }

    /** The image type from its first bytes: the legacy stored bitmaps (BM), the new screen saves PNG / JPEG. */
    static detectImageType(buf: Buffer | null | undefined): 'image/png' | 'image/jpeg' | 'image/bmp' | null {
        if (!buf || buf.length < 4) return null;
        if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
        if (buf[0] === 0xff && buf[1] === 0xd8) return 'image/jpeg';
        if (buf[0] === 0x42 && buf[1] === 0x4d) return 'image/bmp';
        return null;
    }

    /**
     * The signature to show for a member: the file saved by this screen when there is one, otherwise the image migrated
     * from the legacy Bank_Signature table (account number = member number). null when the member has none.
     */
    async getSignatureForMaster(mbno: string): Promise<{ kind: 'file'; path: string } | { kind: 'bytes'; data: Buffer; mime: string } | null> {
        const filePath = await this.getSignaturePathMaster(mbno); // 404 for an unknown member, as before
        if (filePath) {
            const full = path.join(process.cwd(), filePath);
            if (fs.existsSync(full)) return { kind: 'file', path: full };
        }
        const rows = await this.dataSource.query(
            `SELECT signature FROM bank_signature WHERE btrim(account_number) = $1 AND signature IS NOT NULL LIMIT 1`, [String(mbno).trim()]);
        const data: Buffer | null = rows?.[0]?.signature ?? null;
        const mime = SignatureService.detectImageType(data);
        if (!data || !mime) return null;
        return { kind: 'bytes', data, mime };
    }

    async getSignaturePathMaster(mbno: string): Promise<string | null> {
        const rows = await this.dataSource.query(
            `SELECT signature_image_path FROM member_master WHERE mbno = $1`, [mbno]
        );
        if (!rows || rows.length === 0) {
            throw new NotFoundException(`Member ${mbno} not found in member_master`);
        }
        return rows[0].signature_image_path || null;
    }

    // ── Photo methods (profile / doc_front / doc_back) ────────────────────────

    private photoColumn(type: string): string {
        const map: Record<string, string> = {
            profile: 'profile_photo_path',
            doc_front: 'doc_front_path',
            doc_back: 'doc_back_path',
        };
        const col = map[type];
        if (!col) throw new BadRequestException(`Unknown photo type: ${type}`);
        return col;
    }

    async uploadPhotoMaster(mbno: string, filePath: string, type: string): Promise<void> {
        // ES-925: an unknown type removes the file the upload already stored, like an unknown member does
        let col: string;
        try { col = this.photoColumn(type); } catch (err) { try { fs.unlinkSync(filePath); } catch (_) { /* ignore */ } throw err; }
        const rows = await this.requireMemberOrCleanup(
            mbno, filePath, `SELECT mbno, ${col} FROM member_master WHERE mbno = $1`,
        );
        const existing = rows[0][col];
        const relativePath = filePath.replace(process.cwd(), '').replace(/\\/g, '/').replace(/^\//, '');
        // update the row first, delete the old file after (ES-403)
        try {
            await this.dataSource.query(`UPDATE member_master SET ${col} = $1 WHERE mbno = $2`, [relativePath, mbno]);
        } catch (err) {
            try { fs.unlinkSync(filePath); } catch (_) { /* ignore */ }
            throw err;
        }
        this.removeOldFile(existing, relativePath);
    }

    async getPhotoPathMaster(mbno: string, type: string): Promise<string | null> {
        const col = this.photoColumn(type);
        const rows = await this.dataSource.query(
            `SELECT ${col} FROM member_master WHERE mbno = $1`, [mbno]
        );
        if (!rows || rows.length === 0) throw new NotFoundException(`Member ${mbno} not found`);
        return rows[0][col] || null;
    }

    async deletePhotoMaster(mbno: string, type: string): Promise<void> {
        const col = this.photoColumn(type);
        const rows = await this.dataSource.query(
            `SELECT ${col} FROM member_master WHERE mbno = $1`, [mbno]
        );
        if (!rows || rows.length === 0) throw new NotFoundException(`Member ${mbno} not found`);
        const photoPath = rows[0][col];
        if (photoPath) {
            const fullPath = path.join(process.cwd(), photoPath);
            if (fs.existsSync(fullPath)) { try { fs.unlinkSync(fullPath); } catch (_) { /* ignore */ } }
            await this.dataSource.query(`UPDATE member_master SET ${col} = NULL WHERE mbno = $1`, [mbno]);
        }
    }

    // ==================== KYC Documents (multi-document per member) ====================

    /** Create the member_documents table on first use (no migration tooling in this project). */
    private async ensureDocumentsTable(): Promise<void> {
        await this.dataSource.query(`
            CREATE TABLE IF NOT EXISTS member_documents (
                id SERIAL PRIMARY KEY,
                mbno numeric,
                doc_type varchar(50),
                file_name varchar(255),
                file_path varchar(500),
                uploaded_at timestamp DEFAULT NOW()
            )
        `);
    }

    async addDocument(mbno: string, docType: string, filePath: string, originalName: string): Promise<any> {
        // Verify the member exists; otherwise clean up the orphaned file
        await this.requireMemberOrCleanup(mbno, filePath, `SELECT mbno FROM member_master WHERE mbno = $1`);
        await this.ensureDocumentsTable();
        const relativePath = filePath.replace(process.cwd(), '').replace(/\\/g, '/').replace(/^\//, '');
        const rows = await this.dataSource.query(
            `INSERT INTO member_documents (mbno, doc_type, file_name, file_path)
             VALUES ($1, $2, $3, $4) RETURNING id, doc_type, file_name, uploaded_at`,
            [mbno, (docType || 'Other').substring(0, 50), (originalName || '').substring(0, 255), relativePath]
        );
        return rows[0];
    }

    async listDocuments(mbno: string): Promise<any[]> {
        await this.ensureDocumentsTable();
        return this.dataSource.query(
            `SELECT id, doc_type AS "docType", file_name AS "fileName", uploaded_at AS "uploadedAt"
             FROM member_documents WHERE mbno = $1 ORDER BY uploaded_at DESC`,
            [mbno]
        );
    }

    // BUG FIX (IDOR): these previously looked up member_documents by `id` alone,
    // never checking the row's `mbno` matched the `:mbno` in the URL — confirmed
    // live that a document uploaded for member A could be fetched and deleted
    // through member B's URL (id is a plain SERIAL, trivially enumerable). Both
    // methods now require the caller-supplied mbno to match the document's owner.
    async getDocumentPath(id: number, mbno: string): Promise<string | null> {
        await this.ensureDocumentsTable();
        const rows = await this.dataSource.query(
            `SELECT file_path FROM member_documents WHERE id = $1 AND mbno = $2`, [id, mbno]
        );
        return rows && rows.length > 0 ? rows[0].file_path : null;
    }

    async deleteDocument(id: number, mbno: string): Promise<void> {
        await this.ensureDocumentsTable();
        const rows = await this.dataSource.query(
            `SELECT file_path FROM member_documents WHERE id = $1 AND mbno = $2`, [id, mbno]
        );
        if (!rows || rows.length === 0) throw new NotFoundException(`Document ${id} not found for member ${mbno}`);
        const filePath = rows[0].file_path;
        if (filePath) {
            const fullPath = path.join(process.cwd(), filePath);
            if (fs.existsSync(fullPath)) { try { fs.unlinkSync(fullPath); } catch (_) { /* ignore */ } }
        }
        await this.dataSource.query(`DELETE FROM member_documents WHERE id = $1 AND mbno = $2`, [id, mbno]);
    }
}
