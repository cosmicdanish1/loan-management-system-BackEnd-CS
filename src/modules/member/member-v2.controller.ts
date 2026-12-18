import { RequireMenuAction } from '../auth/guards/menu-right.guard';
import { ANY_WINDOW_RIGHT } from '../auth/menu-action-map';
import {
    Controller,
    Get,
    Post,
    Body,
    Patch,
    Param,
    Delete,
    Query,
    Req,
    ParseIntPipe,
    UseInterceptors,
    UploadedFile,
    StreamableFile,
    Res,
    NotFoundException,
    GoneException,
    ParseFilePipeBuilder,
    HttpStatus,
    UseGuards,
} from '@nestjs/common';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { FileInterceptor } from '@nestjs/platform-express';
import { assertUploadedContent } from './config/file-signature';
import { ApiTags, ApiOperation, ApiResponse, ApiConsumes, ApiBody, ApiParam } from '@nestjs/swagger';
import { MemberCrudService, MemberLookupService, MemberBalanceService, SignatureService, MemberCompleteDetailService } from './services-v2';
import { MemberNoPipe } from './pipes/member-no.pipe';
import { signatureUploadConfig, photoUploadConfig, documentUploadConfig } from './config/multer.config';
import { createReadStream, existsSync } from 'fs';
import { join, extname } from 'path';
import type { Response } from 'express';
import {
    CreateMemberDto,
    UpdateMemberDto,
    MemberResponseDto,
    SearchMemberDto,
} from './dto';

/**
 * Member V2 Controller - Restructured endpoints using separated services.
 * 
 * @version 2.0 - Part of backend restructuring
 * 
 * All routes are prefixed with /v2/members to run alongside original routes.
 * After migration is complete, these will replace the original routes.
 */
@ApiTags('Members')
@Controller('members')
export class MemberV2Controller {
    constructor(
        private readonly memberCrudService: MemberCrudService,
        private readonly memberLookupService: MemberLookupService,
        private readonly memberBalanceService: MemberBalanceService,
        private readonly signatureService: SignatureService,
        private readonly completeDetailService: MemberCompleteDetailService,
    ) { }

    // ==================== CRUD Operations ====================

    // Retired (ES-307): this wrote to the old `members` table, which the society does not use, so a member created here
    // never appeared in Member Master. Members are created with POST /members/save-member (Member Master screen).
    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-955
    @Post()
    @ApiOperation({ summary: 'Retired - use POST /members/save-member (Member Master)', deprecated: true })
    @ApiResponse({ status: 410, description: 'Retired' })
    async create(): Promise<never> {
        throw new GoneException('Creating a member from this route is switched off. Add members from the Member Master screen.');
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get()
    @ApiOperation({ summary: 'Get all members with pagination' })
    async findAll(@Query() searchDto: SearchMemberDto) {
        return this.memberCrudService.findAll(searchDto);
    }

    // ==================== Specific Routes (Must come before :id) ====================

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('statistics')
    @ApiOperation({ summary: 'Get member statistics' })
    async getStatistics() {
        return this.memberCrudService.getStatistics();
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('lookup')
    @ApiOperation({ summary: 'Lookup members for forms and dropdowns' })
    async lookupMembers(
        @Query('search') search?: string,
        @Query('limit') limit?: number,
        @Query('offset') offset?: number,
        @Query('has') has?: string,
        @Query('includeInactive') includeInactive?: string,
    ) {
        return this.memberLookupService.lookupMembers(search, limit, offset, has, includeInactive);
    }

    // ES-738: Quick Search (Ctrl+Space). Logged-in users only, a few rows, never the bulk list.
    /** Quick Search: loan cases, savings and RD accounts by number (read-only, login required). */
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('quick-accounts')
    @UseGuards(JwtAuthGuard)
    async quickAccounts(@Query('q') q?: string) {
        return this.memberLookupService.quickAccounts(String(q ?? ''));
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('quick-search')
    @UseGuards(JwtAuthGuard)
    @ApiOperation({ summary: 'Quick Search: a few members by number or name (login required)' })
    async quickSearchMembers(@Query('q') q?: string) {
        const term = String(q ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
        if (term.length < 2) return [];
        return this.memberLookupService.lookupMembers(term, 8, 0);
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('details/:memberNo')
    @ApiOperation({ summary: 'Get member details by member number' })
    async getMemberDetails(@Param('memberNo', MemberNoPipe) memberNo: string) {
        return this.memberLookupService.getMemberDetailsByNumber(memberNo);
    }

    // ES-550: read-only 360 degree view of one member (personal, service, nominee, balances, share, CD/MD, FRS, loans, RD, FD, SB, dividend, ledger)
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('complete-detail/:memberNo')
    @ApiOperation({ summary: 'Get every detail held for one member (read-only)' })
    async getCompleteDetail(
        @Param('memberNo', MemberNoPipe) memberNo: string,
        @Query('fromDate') fromDate?: string,
        @Query('toDate') toDate?: string,
    ) {
        return this.completeDetailService.getCompleteDetail(memberNo, fromDate, toDate);
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('find/:memberNo')
    @ApiOperation({ summary: 'Find member by member number' })
    async findByMemberNumber(@Param('memberNo', MemberNoPipe) memberNo: string) {
        return this.memberLookupService.findByMemberNumber(memberNo);
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('generate/member-number')
    @ApiOperation({ summary: 'Preview the next member number (read-only, does not consume the number)' })
    async generateMemberNumber() {
        // Form pre-filling only: the number is allocated when the member is saved (ES-310).
        const memberNumber = await this.memberCrudService.peekNextMemberNumber();
        return { memberNumber };
    }

    // ==================== Parameterized Routes ====================

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get(':id')
    @ApiOperation({ summary: 'Get member by ID' })
    async findOne(@Param('id', ParseIntPipe) id: number): Promise<MemberResponseDto> {
        return this.memberCrudService.findOne(id);
    }

    // Retired (ES-307): it updated the old `members` table, so it failed for every real member number.
    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-955
    @Patch(':id')
    @ApiOperation({ summary: 'Retired - change a member in Member Master', deprecated: true })
    @ApiResponse({ status: 410, description: 'Retired' })
    async update(): Promise<never> {
        throw new GoneException('Changing a member from this route is switched off. Change members in the Member Master screen.');
    }

    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-955
    @Delete(':id')
    @ApiOperation({ summary: 'Delete member' })
    async remove(@Param('id', ParseIntPipe) id: number): Promise<void> {
        return this.memberCrudService.remove(id);
    }

    // ==================== Balance Operations ====================

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('balance/:memberNo')
    @ApiOperation({ summary: 'Get comprehensive member balance' })
    async getMemberBalance(@Param('memberNo', MemberNoPipe) memberNo: string) {
        return this.memberBalanceService.getMemberBalance(memberNo);
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('balance/:memberNo/quick')
    @ApiOperation({ summary: 'Get quick balance summary' })
    async getQuickBalance(@Param('memberNo', MemberNoPipe) memberNo: string) {
        return this.memberBalanceService.getQuickBalance(memberNo);
    }

    // ==================== Signature Operations ====================

    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-955
    @Post(':id/signature')
    @ApiOperation({ summary: 'Upload member signature' })
    @ApiConsumes('multipart/form-data')
    @ApiBody({
        schema: {
            type: 'object',
            properties: {
                file: {
                    type: 'string',
                    format: 'binary',
                },
            },
        },
    })
    @UseInterceptors(FileInterceptor('file', signatureUploadConfig))
    async uploadSignature(
        @Param('id', ParseIntPipe) id: number,
        @UploadedFile(
            new ParseFilePipeBuilder()
                // NOTE: addFileTypeValidator is intentionally omitted.
                // NestJS FileTypeValidator reads file.buffer, which diskStorage never populates.
                // MIME-type filtering is handled by signatureUploadConfig.fileFilter in multer.config.ts.
                .addMaxSizeValidator({
                    maxSize: 2 * 1024 * 1024, // 2MB
                })
                .build({
                    errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY,
                    fileIsRequired: true,
                }),
        ) file: Express.Multer.File,
    ) {
        assertUploadedContent(file, 'image'); // ES-1113
        return this.signatureService.uploadSignature(id, file.path);
    }

    // The id is the member number, as in GET /members/{id}: real members live in member_master, so this answers exactly
    // like GET /members/master/{mbno}/signature. (It used to read the near-empty old `members` table and said "not found".)
    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get(':id/signature')
    @ApiOperation({ summary: 'Get member signature image (id = member number)' })
    async getSignature(
        @Param('id', ParseIntPipe) id: number,
        @Res({ passthrough: true }) res: Response,
    ): Promise<StreamableFile> {
        return this.getSignatureMaster(String(id), res);
    }

    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-955
    @Delete(':id/signature')
    @ApiOperation({ summary: 'Delete member signature' })
    async deleteSignature(@Param('id', ParseIntPipe) id: number) {
        return this.signatureService.deleteSignature(id);
    }

    // ==================== member_master Signature Routes (legacy members) ====================
    // BUG FIX 1+2: The /:id/signature routes above use the TypeORM `members` table (new system).
    // Real members live in member_master and are identified by mbno (string).
    // These routes use mbno and store paths in member_master.signature_image_path.

    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-1005
    @Post('master/:mbno/signature')
    @ApiOperation({ summary: 'Upload signature for legacy member_master member' })
    @ApiConsumes('multipart/form-data')
    @ApiBody({ schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary', description: 'Signature image, at most 2 MB' } } } })
    @UseInterceptors(FileInterceptor('file', signatureUploadConfig))
    async uploadSignatureMaster(
        @Param('mbno', MemberNoPipe) mbno: string,
        @UploadedFile(
            new ParseFilePipeBuilder()
                // NOTE: addFileTypeValidator omitted — diskStorage does not populate file.buffer,
                // so NestJS FileTypeValidator always fails. MIME filtering is done by multer.config.ts fileFilter.
                .addMaxSizeValidator({ maxSize: 2 * 1024 * 1024 })
                .build({ errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY, fileIsRequired: true }),
        ) file: Express.Multer.File,
    ) {
        assertUploadedContent(file, 'image'); // ES-1113
        await this.signatureService.uploadSignatureMaster(mbno, file.path);
        return { message: 'Signature uploaded successfully', mbno };
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('master/:mbno/signature')
    @ApiOperation({ summary: 'Get signature image for legacy member_master member' })
    async getSignatureMaster(
        @Param('mbno', MemberNoPipe) mbno: string,
        @Res({ passthrough: true }) res: Response,
    ): Promise<StreamableFile> {
        const found = await this.signatureService.getSignatureForMaster(mbno);
        if (!found) {
            const e = new Error('Signature not found'); (e as any).status = 404; throw e;
        }
        if (found.kind === 'bytes') {
            res.set({ 'Content-Type': found.mime, 'Content-Disposition': 'inline; filename="signature"' });
            return new StreamableFile(found.data);
        }
        const ext = extname(found.path).toLowerCase();
        const mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
        res.set({ 'Content-Type': mimeType, 'Content-Disposition': `inline; filename="signature${ext}"` });
        return new StreamableFile(createReadStream(found.path));
    }

    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-1005
    @Delete('master/:mbno/signature')
    @ApiOperation({ summary: 'Delete signature for legacy member_master member' })
    async deleteSignatureMaster(@Param('mbno', MemberNoPipe) mbno: string) {
        await this.signatureService.deleteSignatureMaster(mbno);
        return { message: 'Signature deleted', mbno };
    }

    // ==================== Photo Routes (profile / doc_front / doc_back) ====================
    // Restored from 2cfd3e7^ (the commit dropped them while the Member Master screen still calls them).

    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-955
    @Post('master/:mbno/photo/:type')
    @ApiOperation({ summary: 'Upload photo for member_master member (type: profile | doc_front | doc_back)' })
    @ApiConsumes('multipart/form-data')
    @ApiParam({ name: 'type', enum: ['profile', 'doc_front', 'doc_back'], description: 'Which picture this is' })
    @ApiBody({ schema: { type: 'object', required: ['file'], properties: { file: { type: 'string', format: 'binary', description: 'Photo, at most 5 MB' } } } })
    @UseInterceptors(FileInterceptor('file', photoUploadConfig))
    async uploadPhotoMaster(
        @Param('mbno', MemberNoPipe) mbno: string,
        @Param('type') type: string,
        @UploadedFile(
            new ParseFilePipeBuilder()
                .addMaxSizeValidator({ maxSize: 5 * 1024 * 1024 })
                .build({ errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY, fileIsRequired: true }),
        ) file: Express.Multer.File,
    ) {
        assertUploadedContent(file, 'image'); // ES-1113
        await this.signatureService.uploadPhotoMaster(mbno, file.path, type);
        return { message: `Photo (${type}) uploaded successfully`, mbno, type };
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('master/:mbno/photo/:type')
    @ApiOperation({ summary: 'Get photo for member_master member' })
    async getPhotoMaster(
        @Param('mbno', MemberNoPipe) mbno: string,
        @Param('type') type: string,
        @Res({ passthrough: true }) res: Response,
    ): Promise<StreamableFile> {
        const filePath = await this.signatureService.getPhotoPathMaster(mbno, type);
        if (!filePath) throw new NotFoundException('Photo not found');
        const fullPath = join(process.cwd(), filePath);
        if (!existsSync(fullPath)) throw new NotFoundException('Photo file missing on disk');
        const ext = extname(filePath).toLowerCase();
        const mimeType = ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png';
        res.set({ 'Content-Type': mimeType, 'Content-Disposition': `inline; filename="${type}${ext}"` });
        return new StreamableFile(createReadStream(fullPath));
    }

    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-955
    @Delete('master/:mbno/photo/:type')
    @ApiOperation({ summary: 'Delete photo for member_master member' })
    async deletePhotoMaster(@Param('mbno', MemberNoPipe) mbno: string, @Param('type') type: string) {
        await this.signatureService.deletePhotoMaster(mbno, type);
        return { message: `Photo (${type}) deleted`, mbno };
    }

    // ==================== KYC Documents (multi-document per member) ====================

    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-955
    @Post('master/:mbno/document')
    @ApiOperation({ summary: 'Upload a KYC document (body: docType) for a member' })
    @ApiConsumes('multipart/form-data')
    @UseInterceptors(FileInterceptor('file', documentUploadConfig))
    async uploadDocument(
        @Param('mbno', MemberNoPipe) mbno: string,
        @Body('docType') docType: string,
        @UploadedFile(
            new ParseFilePipeBuilder()
                .addMaxSizeValidator({ maxSize: 10 * 1024 * 1024 })
                .build({ errorHttpStatusCode: HttpStatus.UNPROCESSABLE_ENTITY, fileIsRequired: true }),
        ) file: Express.Multer.File,
    ) {
        assertUploadedContent(file, 'document'); // ES-1113
        const doc = await this.signatureService.addDocument(mbno, docType, file.path, file.originalname);
        return { message: 'Document uploaded', mbno, document: doc };
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('master/:mbno/documents')
    @ApiOperation({ summary: 'List KYC documents for a member' })
    async listDocuments(@Param('mbno', MemberNoPipe) mbno: string) {
        return this.signatureService.listDocuments(mbno);
    }

    @RequireMenuAction(...ANY_WINDOW_RIGHT) // ES-941
    @Get('master/:mbno/document/:id')
    @ApiOperation({ summary: 'Stream/download a KYC document file' })
    async getDocument(
        @Param('mbno', MemberNoPipe) mbno: string,
        @Param('id') id: string,
        @Res({ passthrough: true }) res: Response,
    ): Promise<StreamableFile> {
        const filePath = await this.signatureService.getDocumentPath(parseInt(id, 10), mbno);
        if (!filePath) throw new NotFoundException('Document not found');
        const fullPath = join(process.cwd(), filePath);
        if (!existsSync(fullPath)) throw new NotFoundException('Document file missing on disk');
        const ext = extname(filePath).toLowerCase();
        const mimeType = ext === '.pdf' ? 'application/pdf' : (ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg' : 'image/png');
        res.set({ 'Content-Type': mimeType, 'Content-Disposition': `inline; filename="document${ext}"` });
        return new StreamableFile(createReadStream(fullPath));
    }

    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-955
    @Delete('master/:mbno/document/:id')
    @ApiOperation({ summary: 'Delete a KYC document' })
    async deleteDocument(@Param('mbno', MemberNoPipe) mbno: string, @Param('id') id: string) {
        await this.signatureService.deleteDocument(parseInt(id, 10), mbno);
        return { message: 'Document deleted', id };
    }

    // ==================== Legacy Support ====================

    @RequireMenuAction('MEMBER_MASTER', 'SIGNATURE_SCANNING') // ES-955
    @Post('save-member')
    @ApiOperation({ summary: 'Save member to legacy member_master table' })
    async saveMemberMaster(@Body() memberData: any, @Req() req: any) {
        // ES-1020: the poster of the new-member CD voucher is the signed-in user, never a name from the body
        return this.memberCrudService.saveMemberMaster(memberData, req?.user?.username || req?.user?.susername);
    }
}
