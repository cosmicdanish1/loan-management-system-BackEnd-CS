import { BadRequestException, Controller, Delete, Get, NotFoundException, Param, Patch, Post, Body, Query, Req, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiOperation, ApiBearerAuth } from '@nestjs/swagger';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { RoleGuard } from '../auth/guards/role.guard';
import { Roles } from '../auth/decorators/roles.decorator';
import { UserRole } from '../auth/entities/user.entity';
import { AiChatService } from './ai-chat.service';
import { KnowledgeService } from './knowledge.service';
import { KovaAgentService } from './tools/kova-agent.service';
import { KovaDataService } from './kova-data.service';
import { KovaSetupService } from './kova-setup.service';
import { KovaEngineService } from './kova-engine.service';
import { KovaImportService } from './kova-import.service';
import { KovaLoadService } from './kova-load.service';
import { curatedChecklistAnswer, curatedDiagramAnswer } from './kova-diagrams';
import { KovaFeedbackService, type FeedbackInput } from './kova-feedback.service';
import { KovaGuardService } from './kova-guard.service';
import { LogPolicyService } from '../admin/services/log-policy.service';
import { AuditLogService } from '../../common/logging/audit.service';
import { KovaExportService, KOVA_EXPORT_FORMATS, type KovaExportFormat } from './kova-export.service';

// Staff assistant: every call needs a signed-in employee (ES-439), so limits and the log are per person.
/**
 * ES-986: a request with no messages, or no readable question, is refused (400) before anything is logged or sent to a provider.
 * It used to answer 201 and write an empty-question row into ai_chat_logs on every call.
 */
export function assertChatMessages(messages: any): Array<{ role: string; content: string }> {
  if (!Array.isArray(messages) || messages.length === 0) throw new BadRequestException('messages must be a non-empty list');
  if (messages.length > 100) throw new BadRequestException('messages can hold at most 100 entries');
  for (const m of messages) {
    if (!m || typeof m !== 'object' || typeof m.role !== 'string' || typeof m.content !== 'string') {
      throw new BadRequestException('each message needs a text role and a text content');
    }
    if (m.content.length > 20000) throw new BadRequestException('a message can be at most 20000 characters');
  }
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  if (!lastUser || !lastUser.content.trim()) throw new BadRequestException('the last user message must not be empty');
  return messages;
}

@ApiTags('AI Chat')
@ApiBearerAuth()
@UseGuards(JwtAuthGuard)
@Controller('ai-chat')
export class AiChatController {
  constructor(
    private readonly aiChatService: AiChatService,
    private readonly knowledge?: KnowledgeService,
    private readonly kova?: KovaAgentService,
    private readonly kovaData?: KovaDataService,
    private readonly kovaExport?: KovaExportService,
    private readonly kovaSetup?: KovaSetupService,
    private readonly kovaEngine?: KovaEngineService,
    private readonly kovaImport?: KovaImportService,
    private readonly kovaLoad?: KovaLoadService,
    private readonly kovaFeedback?: KovaFeedbackService,
    private readonly kovaGuard?: KovaGuardService,
    private readonly logPolicy?: LogPolicyService,
  ) {}

  /** Misuse guard (blocked people, prompt injection, harmful requests). Returns the sentence to show when the request must not go on. */
  private async refused(user: any, question: string): Promise<string | null> {
    if (!this.kovaGuard || !Number.isFinite(Number(user?.id))) return null;
    const v = await this.kovaGuard.screen({ id: Number(user.id), username: user?.susername || user?.username, role: user?.role?.name || user?.role || user?.userLevel }, question);
    return v.allowed === false ? v.text : null;
  }

  // Kova AI tools (ES-1181): one plain-language request -> one read-only tool call, run with the caller's own rights.
  @Post('tools/ask')
  @ApiOperation({ summary: 'Kova AI: turn a request into a read-only tool call and return the result (local model)' })
  async askTools(@Body() body: { question: string; chatId?: string }, @Req() req?: any) {
    if (!this.kova) throw new BadRequestException('Kova AI tools are not available');
    if (typeof body?.question !== 'string' || !body.question.trim()) throw new BadRequestException('question must be a non-empty text');
    const user = req?.user;
    const userId = Number(user?.id);
    if (!Number.isFinite(userId)) throw new BadRequestException('A signed-in user is required');
    const who = { userId, username: user?.susername || user?.username };
    const no = await this.refused(user, body.question);
    if (no) return { kind: 'message', text: no, chatId: body.chatId ?? null };
    // what earlier dislikes changed for this kind of question
    const rules = this.kovaFeedback ? await this.kovaFeedback.rulesFor(userId, body.question) : null;
    // an administrator's corrected answer comes first; then a checklist or diagram request is answered from the checked list before any
    // tool is tried (a tool would only ask a confusing question)
    const ready = rules?.correction
      ? { text: rules.correction, sources: [{ title: 'Answer checked by an administrator', heading: 'Written after staff feedback' }] }
      : (curatedChecklistAnswer(body.question) ?? curatedDiagramAnswer(body.question));
    if (ready) {
      const give = async () => ready;
      const g = this.kovaLoad ? await this.kovaLoad.guard(userId, give) : await give();
      const gid = this.kovaData ? await this.kovaData.recordHelp(userId, body.question, g.text, body.chatId, g.sources) : (body.chatId ?? null);
      return { kind: 'guide', text: g.text, sources: g.sources, chatId: gid };
    }
    const reply = this.kovaLoad ? await this.kovaLoad.run(userId, () => this.kova!.ask(body.question, who, { exclude: rules?.avoidTools })) : await this.kova.ask(body.question, who, { exclude: rules?.avoidTools });
    // only an answer from a tool is saved here; when no tool fits the person gets the help answer and the client saves that note
    const chatId = this.kovaData && reply.kind === 'result' ? await this.kovaData.record(userId, body.question, reply, body.chatId) : (body.chatId ?? null);
    // an answer with rows can be downloaded for 10 minutes by the person who asked
    if (this.kovaExport && reply.kind === 'result' && reply.result.status === 'ok') reply.result.exportId = this.kovaExport.hold(userId, reply.result);
    return { ...reply, chatId };
  }

  /** ES-1207: one audit line for an admin or data action; never question text or rows. */
  private audit(action: Parameters<typeof AuditLogService.record>[0], req: any, details: string): void {
    AuditLogService.record(action, String(req?.user?.susername || req?.user?.username || 'system'), details);
  }

  // Kova AI history (ES-1198): only the owner can read or delete their own questions.
  private ownerId(req?: any): number {
    const id = Number(req?.user?.id);
    if (!Number.isFinite(id)) throw new BadRequestException('A signed-in user is required');
    return id;
  }

  @Get('kova/export/:id')
  @ApiOperation({ summary: 'Download a Kova AI answer as csv, xlsx or pdf (only the person who asked, within 10 minutes)' })
  async kovaExportDownload(@Param('id') id: string, @Query('format') format: string, @Res() res: Response, @Req() req?: any) {
    const userId = this.ownerId(req);
    if (!this.kovaExport) throw new BadRequestException('Export is not available');
    if (!KOVA_EXPORT_FORMATS.includes(format as KovaExportFormat)) throw new BadRequestException('format must be csv, xlsx or pdf');
    const held = this.kovaExport.take(userId, id);
    if (!held) { res.status(404).json({ statusCode: 404, message: 'This download has expired. Ask the question again.' }); return; }
    const file = await this.kovaExport.build(held, format as KovaExportFormat);
    if (this.kovaData) await this.kovaData.logExport(userId, req?.user?.susername || req?.user?.username, held.tool, format, held.rows.length);
    this.audit('KOVA_EXPORT_CREATED', req, `Kova export of ${held.tool} as ${format}: ${held.rows.length} row(s)`);
    res.set({ 'Content-Type': file.contentType, 'Content-Disposition': `attachment; filename="${file.filename}"`, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
    res.send(file.body);
  }

  // The person's chat list (ES-1184): newest first, owner only.
  // Is the local AI engine and model on this server? Read-only; any signed-in person may see it (it holds no paths or secrets).
  @Get('kova/setup')
  @ApiOperation({ summary: 'Kova AI setup status: engine, model, hardware, and the steps still to do' })
  async kovaSetupStatus() { return this.kovaSetup ? this.kovaSetup.status() : { state: 'disabled', steps: [] }; }

  // Load control (ES-1209): live numbers and the rules that keep the AI a guest on the server.
  @Get('kova/load')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Kova AI load: CPU, memory, graphics card, response time, line and rules (administrators)' })
  async kovaLoadStatus() { return this.kovaLoad ? this.kovaLoad.status() : null; }

  @Get('kova/load/me')
  @ApiOperation({ summary: 'Is the AI on, slowed down or paused, and my place in line (any signed-in person)' })
  async kovaLoadMine(@Req() req?: any) {
    if (!this.kovaLoad) return { state: 'normal', waiting: 0, position: null };
    const s = this.kovaLoad.status();
    return { state: s.state, waiting: s.queue.waiting, position: this.kovaLoad.positionOf(Number(req?.user?.id)) };
  }

  @Post('kova/load/settings')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Change the Kova AI load rules (administrators)' })
  async kovaLoadSave(@Body() body: Record<string, unknown>, @Req() req?: any) {
    if (!this.kovaLoad) throw new BadRequestException('Kova AI is not available');
    const saved = await this.kovaLoad.saveLoad(body as any, String(req?.user?.susername || req?.user?.username || 'admin'));
    this.audit('KOVA_SETTINGS_CHANGED', req, `Kova AI load rules changed (${Object.keys(body ?? {}).join(', ') || 'no fields'})`);
    return saved;
  }

  @Post('kova/load/enabled')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Switch every Kova AI feature on or off (administrators)' })
  async kovaLoadEnabled(@Body() body: { on: boolean }, @Req() req?: any) {
    if (!this.kovaLoad || typeof body?.on !== 'boolean') throw new BadRequestException('on must be true or false');
    await this.kovaLoad.setEnabled(body.on, String(req?.user?.susername || req?.user?.username || 'admin'));
    this.audit('KOVA_SETTINGS_CHANGED', req, `Kova AI switched ${body.on ? 'on' : 'off'}`);
    return this.kovaLoad.status();
  }

  // Install of the AI engine on the server (phase 3). Administrators only; progress can be read by anyone signed in.
  @Get('kova/setup/engine')
  @ApiOperation({ summary: 'Progress of the Kova AI engine install' })
  async kovaEngineProgress() { return this.kovaEngine ? this.kovaEngine.job() : null; }

  @Post('kova/setup/engine')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Download, check, unpack and start the Kova AI engine on the server (administrators)' })
  async kovaEngineStart(@Body() body?: { folder?: string }, @Req() req?: any) {
    if (!this.kovaEngine) throw new BadRequestException('Kova AI setup is not available');
    this.audit('KOVA_SETUP_ACTION', req, `Kova AI engine install started${body?.folder ? ' from a folder' : ' (download)'}`);
    return this.kovaEngine.startInstall(String(req?.user?.susername || req?.user?.username || 'admin'), body?.folder);
  }

  @Post('kova/setup/engine/check')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Check a folder or USB stick holding the AI engine zip (administrators)' })
  async kovaEngineCheck(@Body() body: { folder?: string }) {
    if (!this.kovaEngine) throw new BadRequestException('Kova AI setup is not available');
    const z = this.kovaEngine.findLocalZip(String(body?.folder ?? ''));
    return { ok: !!z.file, size: z.size, problem: z.problem };
  }

  @Post('kova/setup/engine/cancel')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Cancel the Kova AI engine install (administrators)' })
  async kovaEngineCancel(@Req() req?: any) {
    if (!this.kovaEngine) throw new BadRequestException('Kova AI setup is not available');
    this.audit('KOVA_SETUP_ACTION', req, 'Kova AI engine install cancelled');
    return this.kovaEngine.cancelInstall(String(req?.user?.susername || req?.user?.username || 'admin'));
  }

  // Offline import of the AI model from a folder or USB stick on the server (phase 4). Administrators only.
  @Get('kova/setup/import')
  @ApiOperation({ summary: 'Progress of the Kova AI model import' })
  async kovaImportProgress() { return this.kovaImport ? this.kovaImport.job() : null; }

  @Post('kova/setup/import/check')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Check a folder holding a copied Kova AI model (administrators)' })
  async kovaImportCheck(@Body() body: { folder?: string }) {
    if (!this.kovaImport) throw new BadRequestException('Kova AI setup is not available');
    return this.kovaImport.scan(String(body?.folder ?? ''));
  }

  @Post('kova/setup/import')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Import the Kova AI model from a folder on the server (administrators)' })
  async kovaImportStart(@Body() body: { folder?: string }, @Req() req?: any) {
    if (!this.kovaImport) throw new BadRequestException('Kova AI setup is not available');
    this.audit('KOVA_SETUP_ACTION', req, 'Kova AI model import started');
    return this.kovaImport.start(String(req?.user?.susername || req?.user?.username || 'admin'), String(body?.folder ?? ''));
  }

  @Post('kova/setup/import/cancel')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Cancel the Kova AI model import (administrators)' })
  async kovaImportCancel(@Req() req?: any) {
    if (!this.kovaImport) throw new BadRequestException('Kova AI setup is not available');
    this.audit('KOVA_SETUP_ACTION', req, 'Kova AI model import cancelled');
    return this.kovaImport.cancel(String(req?.user?.susername || req?.user?.username || 'admin'));
  }

  // Download of the AI model on the server (phase 2). Administrators only; progress can be read by anyone signed in.
  @Get('kova/setup/pull')
  @ApiOperation({ summary: 'Progress of the Kova AI model download' })
  async kovaPullProgress() { return this.kovaSetup ? this.kovaSetup.pullJob() : null; }

  @Post('kova/setup/pull')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Download the Kova AI model on the server (administrators)' })
  async kovaPullStart(@Req() req?: any) {
    if (!this.kovaSetup) throw new BadRequestException('Kova AI setup is not available');
    this.audit('KOVA_SETUP_ACTION', req, 'Kova AI model download started');
    return this.kovaSetup.startPull(String(req?.user?.susername || req?.user?.username || 'admin'));
  }

  @Post('kova/setup/pull/cancel')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Cancel the Kova AI model download (administrators)' })
  async kovaPullCancel(@Req() req?: any) {
    if (!this.kovaSetup) throw new BadRequestException('Kova AI setup is not available');
    this.audit('KOVA_SETUP_ACTION', req, 'Kova AI model download cancelled');
    return this.kovaSetup.cancelPull(String(req?.user?.susername || req?.user?.username || 'admin'));
  }

  @Get('kova/chats')
  @ApiOperation({ summary: 'My Kova AI chats' })
  async kovaChats(@Req() req?: any) { return this.kovaData ? this.kovaData.listChats(this.ownerId(req)) : []; }

  @Get('kova/chats/:id')
  @ApiOperation({ summary: 'The questions and notes of one of my Kova AI chats' })
  async kovaChat(@Param('id') id: string, @Req() req?: any) {
    const rows = this.kovaData ? await this.kovaData.chatMessages(this.ownerId(req), id) : null;
    if (!rows) throw new NotFoundException('Chat not found');
    return rows;
  }

  @Patch('kova/chats/:id')
  @ApiOperation({ summary: 'Rename one of my Kova AI chats' })
  async kovaChatRename(@Param('id') id: string, @Body() body: { title: string }, @Req() req?: any) {
    const ok = this.kovaData ? await this.kovaData.renameChat(this.ownerId(req), id, body?.title) : false;
    if (!ok) throw new BadRequestException('The chat was not found or the title is empty');
    return { ok };
  }

  @Delete('kova/chats/:id')
  @ApiOperation({ summary: 'Delete one of my Kova AI chats' })
  async kovaChatDelete(@Param('id') id: string, @Req() req?: any) {
    const ok = this.kovaData ? await this.kovaData.deleteChat(this.ownerId(req), id) : false;
    if (!ok) throw new NotFoundException('Chat not found');
    this.audit('KOVA_HISTORY_DELETED', req, 'Kova AI chat deleted');
    return { ok };
  }

  // A help answer streamed from the guides is saved into the chat as a short note.
  @Post('kova/chats/note')
  @ApiOperation({ summary: 'Save a help answer into a Kova AI chat' })
  async kovaChatNote(@Body() body: { question: string; answer: string; chatId?: string; sources?: Array<{ title: string; heading?: string }> }, @Req() req?: any) {
    const userId = this.ownerId(req);
    if (typeof body?.question !== 'string' || !body.question.trim() || typeof body?.answer !== 'string') throw new BadRequestException('question and answer must be text');
    return { chatId: this.kovaData ? await this.kovaData.recordHelp(userId, body.question, body.answer, body.chatId, Array.isArray(body.sources) ? body.sources.filter((s) => s && typeof s.title === 'string') : undefined) : null };
  }

  @Get('kova/history')
  @ApiOperation({ summary: 'My Kova AI questions inside the keep time (3 days unless an administrator changed it)' })
  async kovaHistory(@Query('limit') limit?: string, @Req() req?: any) {
    return this.kovaData ? this.kovaData.history(this.ownerId(req), Number(limit) || 100) : [];
  }

  @Delete('kova/history')
  @ApiOperation({ summary: 'Delete all my Kova AI history' })
  async kovaHistoryClear(@Req() req?: any) {
    const deleted = this.kovaData ? await this.kovaData.deleteMine(this.ownerId(req)) : 0;
    this.audit('KOVA_HISTORY_DELETED', req, `Kova AI history cleared: ${deleted} entr${deleted === 1 ? 'y' : 'ies'}`);
    return { deleted };
  }

  @Delete('kova/history/:id')
  @ApiOperation({ summary: 'Delete one of my Kova AI history entries' })
  async kovaHistoryOne(@Param('id') id: string, @Req() req?: any) {
    const deleted = this.kovaData ? await this.kovaData.deleteMine(this.ownerId(req), id) : 0;
    this.audit('KOVA_HISTORY_DELETED', req, `Kova AI history entry deleted: ${deleted}`);
    return { deleted };
  }

  @Get('kova/data')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Kova AI data sizes, retention and the conversation-backup switch (administrators)' })
  async kovaDataInfo() {
    return this.kovaData ? this.kovaData.counts() : null;
  }

  @Get('kova/audit')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Kova AI audit log: who ran which tool (administrators; no question text)' })
  async kovaAudit(@Query('limit') limit?: string, @Query('userId') userId?: string) {
    return this.kovaData ? this.kovaData.auditList(Number(limit) || 200, userId && /^\d+$/.test(userId) ? Number(userId) : undefined) : [];
  }

  @Get('kova/history-days')
  @ApiOperation({ summary: 'How many days Kova AI chats are kept' })
  async kovaHistoryDays() {
    return { days: this.kovaData ? await this.kovaData.historyDays() : 3 };
  }

  @Patch('kova/history-days')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Change how many days Kova AI chats are kept, 1 to 365 (administrators); older chats are deleted at once' })
  async kovaSetHistoryDays(@Body() body: { days: number }, @Req() req?: any) {
    if (!this.kovaData) throw new BadRequestException('Kova AI data is not available');
    const days = await this.kovaData.setHistoryDays(Number(body?.days));
    if (days === null) throw new BadRequestException('days must be a whole number from 1 to 365');
    this.audit('KOVA_HISTORY_DAYS_CHANGED', req, `Kova AI chats are kept for ${days} day(s)`);
    return { days };
  }

  @Patch('kova/backup-conversations')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Switch whether Kova AI conversations are included in database backups (administrators)' })
  async kovaBackupSwitch(@Body() body: { on: boolean }, @Req() req?: any) {
    if (typeof body?.on !== 'boolean') throw new BadRequestException('on must be true or false');
    if (!this.kovaData) throw new BadRequestException('Kova AI data is not available');
    const on = await this.kovaData.setBackupSwitch(body.on);
    this.audit('KOVA_BACKUP_SWITCH_CHANGED', req, `Kova AI conversations in database backups: ${on ? 'on' : 'off'}`);
    return { on };
  }

  @Post()
  @ApiOperation({ summary: 'Chat with AI assistant' })
  async chat(@Body() body: { messages: Array<{ role: string; content: string }>; route?: string }, @Req() req?: any) {
    const user = req?.user;
    const sent = assertChatMessages(body?.messages);
    const no = await this.refused(user, [...sent].reverse().find((m) => m.role === 'user')?.content ?? '');
    if (no) return { reply: no, provider: 'guard', status: 'OK' };
    const run = () => this.aiChatService.chat(assertChatMessages(body?.messages), {
      userId: user?.id != null ? String(user.id) : undefined,
      username: user?.susername || user?.username,
      role: user?.role?.name || user?.role || user?.userLevel,
      route: typeof body?.route === 'string' ? body.route : undefined,
    });
    return this.kovaLoad && Number.isFinite(Number(user?.id)) ? this.kovaLoad.guard(Number(user.id), run) : run();
  }

  // Same as POST /ai-chat but the answer arrives piece by piece (server-sent events), so a slow provider
  // shows words at once instead of a spinner. Events: {type:'delta',text} ... then one {type:'done', ...result}.
  // Rate-limit errors are thrown before any byte is written, so the browser still gets a normal HTTP 429.
  @Post('stream')
  @ApiOperation({ summary: 'Chat with AI assistant, streamed (text/event-stream)' })
  async stream(@Body() body: { messages: Array<{ role: string; content: string }>; route?: string }, @Req() req: any, @Res() res: Response) {
    const user = req?.user;
    let started = false;
    const write = (obj: unknown) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify(obj)}\n\n`);
      (res as any).flush?.(); // the compression middleware buffers unless flushed
    };
    const begin = () => {
      if (started) return;
      started = true;
      res.status(200);
      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders?.();
    };
    const ctx = {
      userId: user?.id != null ? String(user.id) : undefined,
      username: user?.susername || user?.username,
      role: user?.role?.name || user?.role || user?.userLevel,
      route: typeof body?.route === 'string' ? body.route : undefined,
    };
    try {
      const sent = assertChatMessages(body?.messages);
      const no = await this.refused(user, [...sent].reverse().find((m) => m.role === 'user')?.content ?? '');
      if (no) {
        begin();
        write({ type: 'delta', text: no });
        write({ type: 'done', reply: no, provider: 'guard', status: 'OK' });
        res.end();
        return;
      }
      const runChat = () => this.aiChatService.chat(assertChatMessages(body?.messages), ctx, (text) => {
        begin();
        write({ type: 'delta', text });
      });
      const result = this.kovaLoad && Number.isFinite(Number(user?.id)) ? await this.kovaLoad.guard(Number(user.id), runChat) : await runChat();
      begin();
      write({ type: 'done', ...result });
    } catch (err: any) {
      if (!started) {
        // nothing sent yet: answer like any other endpoint (429 for the rate limit, 500 otherwise)
        const status = typeof err?.getStatus === 'function' ? err.getStatus() : 500;
        res.status(status).json({ statusCode: status, message: err?.message || 'AI chat failed' });
        return;
      }
      write({ type: 'error', message: 'The answer was interrupted. Please ask again.' });
    }
    res.end();
  }

  @Get('health')
  @ApiOperation({ summary: 'Provider setup and 24-hour numbers for the assistant (no question text)' })
  async health() {
    return this.aiChatService.health();
  }

  // Questions staff type can contain member details, so the review list is for administrators only.
  @Get('logs')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Recent assistant questions and answers (administrators). filter = failed | down | up' })
  async logs(@Query('filter') filter?: string, @Query('limit') limit?: string) {
    return this.aiChatService.listLogs(filter, Number(limit) || 50);
  }

  // Re-reads backend/knowledge and the documentation folder, so an edited guide is live without a restart.
  @Post('knowledge/reload')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Re-index the assistant documents (administrators)' })
  async reloadKnowledge(@Req() req?: any) {
    const r = this.knowledge ? await this.knowledge.reload() : { files: 0, chunks: 0 };
    this.audit('KOVA_KNOWLEDGE_RELOADED', req, `Assistant documents re-indexed: ${(r as any)?.files ?? 0} file(s), ${(r as any)?.chunks ?? 0} passage(s)`);
    return r;
  }

  // ---- Kova AI misuse guard: who is blocked, and switching people back on ---------------------------------------------------------

  @Get('kova/guard/me')
  @ApiOperation({ summary: 'Is Kova AI blocked for me (one day or until switched on), and until when' })
  async kovaGuardMine(@Req() req?: any) {
    return this.kovaGuard ? this.kovaGuard.mine(this.ownerId(req)) : { blocked: false, level: 'ok', until: null, needsDeveloper: false };
  }

  @Get('kova/guard')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'People with refused requests or a block, with their latest masked requests (administrators)' })
  async kovaGuardOverview() {
    return this.kovaGuard ? this.kovaGuard.overview() : [];
  }

  @Post('kova/guard/:userId/unlock')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Switch Kova AI back on for a person (administrators). An administrator who was switched off needs the developer PIN' })
  async kovaGuardUnlock(@Param('userId') userId: string, @Body() body: { pin?: string }, @Req() req?: any) {
    if (!this.kovaGuard) throw new BadRequestException('Kova AI guard is not available');
    if (!/^\d{1,9}$/.test(userId)) throw new BadRequestException('Invalid user id');
    const by = String(req?.user?.susername || req?.user?.username || 'admin');
    const pin = typeof body?.pin === 'string' && body.pin ? body.pin : '';
    const developerOk = !!pin && !!this.logPolicy && this.logPolicy.verifyPin(pin, by);
    return this.kovaGuard.unlock(Number(userId), by, developerOk);
  }

  // ---- Kova AI answer feedback: like / dislike under every answer, and the administrator's review ----------------------------------

  @Post('kova/feedback')
  @ApiOperation({ summary: 'Like or dislike one Kova AI answer (value 1 or -1), with an optional reason and comment' })
  async kovaFeedbackSubmit(@Body() body: FeedbackInput, @Req() req?: any) {
    if (!this.kovaFeedback) throw new BadRequestException('Feedback is not available');
    return this.kovaFeedback.submit({ id: this.ownerId(req), username: req?.user?.susername || req?.user?.username }, body);
  }

  @Get('kova/feedback/review')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Disliked Kova AI answers waiting for review (administrators). status = open | fixed | ignored' })
  async kovaFeedbackReview(@Query('status') status?: string, @Query('limit') limit?: string) {
    const s = status === 'fixed' || status === 'ignored' ? status : 'open';
    return this.kovaFeedback ? this.kovaFeedback.review(s, Number(limit) || 100) : [];
  }

  @Get('kova/feedback/stats')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Likes, dislikes, open dislikes and corrections of the last 30 days (administrators)' })
  async kovaFeedbackStats() {
    return this.kovaFeedback ? this.kovaFeedback.stats() : { likes: 0, dislikes: 0, open: 0, corrections: 0 };
  }

  @Post('kova/feedback/:id/fix')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Write the right answer for a disliked question; it is used first for that kind of question (administrators)' })
  async kovaFeedbackFix(@Param('id') id: string, @Body() body: { answer: string }, @Req() req?: any) {
    if (!this.kovaFeedback) throw new BadRequestException('Feedback is not available');
    if (!/^\d{1,18}$/.test(id)) throw new BadRequestException('Invalid feedback id');
    const admin = String(req?.user?.susername || req?.user?.username || 'admin');
    const r = await this.kovaFeedback.fix(id, body?.answer, admin);
    this.audit('KOVA_FEEDBACK_FIXED', req, `A corrected Kova AI answer was written for feedback ${id}; ${r.fixed} dislike(s) closed`);
    return r;
  }

  @Post('kova/feedback/:id/ignore')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'The dislike was not right: it stops having any effect (administrators)' })
  async kovaFeedbackIgnore(@Param('id') id: string, @Req() req?: any) {
    if (!this.kovaFeedback) throw new BadRequestException('Feedback is not available');
    if (!/^\d{1,18}$/.test(id)) throw new BadRequestException('Invalid feedback id');
    const done = await this.kovaFeedback.ignore(id, String(req?.user?.susername || req?.user?.username || 'admin'));
    this.audit('KOVA_FEEDBACK_IGNORED', req, `Kova AI dislike ${id} marked as not right: ${done}`);
    return { ignored: done };
  }

  @Get('kova/corrections')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'The corrected answers administrators wrote (administrators)' })
  async kovaCorrections() {
    return this.kovaFeedback ? this.kovaFeedback.corrections() : [];
  }

  @Delete('kova/corrections/:id')
  @UseGuards(RoleGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Stop using a corrected answer (administrators)' })
  async kovaCorrectionRemove(@Param('id') id: string, @Req() req?: any) {
    if (!this.kovaFeedback) throw new BadRequestException('Feedback is not available');
    if (!/^\d{1,9}$/.test(id)) throw new BadRequestException('Invalid correction id');
    const removed = await this.kovaFeedback.removeCorrection(Number(id));
    this.audit('KOVA_CORRECTION_REMOVED', req, `Kova AI corrected answer ${id} removed: ${removed}`);
    return { removed };
  }

  @Post('feedback')
  @ApiOperation({ summary: 'Rate an assistant answer: value 1 = helpful, -1 = not helpful' })
  async feedback(@Body() body: { logId: number; value: number }, @Req() req?: any) {
    const user = req?.user;
    const ok = await this.aiChatService.setFeedback(Number(body?.logId), Number(body?.value), user?.susername || user?.username);
    return { saved: ok };
  }
}
