import { randomUUID } from 'node:crypto';
import {
  HttpStatus,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { apiError } from '../chat-agents/chat-agents.types';
import { appendMessage } from '../chat-conversations/chat-conversations.store';
import type { ChatFollowUp, Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { ChatResponderService } from '../whatsapp/chat-responder.service';
import {
  NumberNotConnectedError,
  WhatsAppService,
} from '../whatsapp/whatsapp.service';
import {
  createFollowUpReviewer,
  type FollowUpTurn,
  MAX_FOLLOW_UP_MESSAGE,
} from './follow-up-model';
import {
  IMPORT_DAYS,
  MAX_MESSAGES,
  PhoneChatImporter,
  type StoredMessage,
  storedMessages,
} from './phone-chats';

// Result ids of chats imported from the phone, so they share the API's ids.
export const PHONE_PREFIX = 'phone:';
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const POLL_MS = 10_000;
const LEASE_MS = 120_000;
const PAGE_SIZE = 40;
const REVIEW_CONCURRENCY = 4;
const CHAT_HISTORY_SIZE = 30;

type Settings = { prompt: string; intervalHours: number; enabled: boolean };
export type ResultStatus = 'skipped' | 'draft' | 'sending' | 'sent' | 'failed';
type ReviewResult = {
  status: ResultStatus;
  reason: string;
  message?: string | null;
};
type Agent = NonNullable<Awaited<ReturnType<FollowUpsService['findAgent']>>>;
type Thread = Prisma.ChatConversationGetPayload<{
  include: { messages: true; followUpResults: true };
}>;
type Job = ChatFollowUp & { token: string; userId: string; manual: boolean };
type PhoneChat = Prisma.ChatFollowUpPhoneChatGetPayload<object>;
type Review = ReturnType<typeof createFollowUpReviewer>;

function countOfAll(groups: { _count: { _all: number } }[]) {
  return groups.reduce((total, group) => total + group._count._all, 0);
}

function turnsOf(messages: StoredMessage[]): FollowUpTurn[] {
  return messages.map((message) => ({
    role: message.from_me ? 'assistant' : 'user',
    content: message.text,
    createdAt: new Date(message.at),
  }));
}

@Injectable()
export class FollowUpsService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(FollowUpsService.name);
  private timer?: NodeJS.Timeout;
  private active = false;
  private stopping = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    private readonly whatsapp: WhatsAppService,
    private readonly responder: ChatResponderService,
    private readonly importer: PhoneChatImporter,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.tick(), POLL_MS);
    this.timer.unref();
  }

  onModuleDestroy() {
    this.stopping = true;
    clearInterval(this.timer);
  }

  private async number(userId: string, phoneNumberId: string) {
    const number = await this.prisma.phoneNumber.findFirst({
      where: { id: phoneNumberId, userId },
      select: { phoneNumber: true, chatAgent: { select: { status: true } } },
    });
    if (!number)
      throw apiError(HttpStatus.NOT_FOUND, 'WhatsApp number not found');
    return number;
  }

  private geminiKey() {
    return (
      this.config.get<string>('GEMINI_API_KEY')?.trim() ||
      this.config.get<string>('GOOGLE_API_KEY')?.trim() ||
      ''
    );
  }

  // The latest review's results: chats on the Conversations page first, then
  // chats imported from the phone (ids "phone:<jid>", messages inline).
  async get(
    userId: string,
    phoneNumberId: string,
    page: number,
    status?: ResultStatus,
  ) {
    await this.number(userId, phoneNumberId);
    const [config, phoneImport] = await Promise.all([
      this.prisma.chatFollowUp.findUnique({ where: { phoneNumberId } }),
      this.importer.status(phoneNumberId),
    ]);
    if (!config)
      return {
        config: null,
        results: [],
        total: 0,
        filtered_total: 0,
        counts: {},
        page_size: PAGE_SIZE,
        ai_ready: Boolean(this.geminiKey()),
        phone_import: phoneImport,
      };

    const running = Boolean(
      config.leaseUntil && config.leaseUntil.getTime() > Date.now(),
    );
    const runToken = running ? config.leaseToken : config.lastRunToken;
    const where = {
      phoneNumberId,
      runToken: runToken ?? '',
      conversation: { userId, phoneNumberId },
    };
    const phoneWhere = {
      phoneNumberId,
      runToken: runToken ?? '',
      status: { not: null },
    };
    const [groups, phoneGroups] = runToken
      ? await Promise.all([
          this.prisma.chatFollowUpResult.groupBy({
            by: ['status'],
            where,
            _count: { _all: true },
          }),
          this.prisma.chatFollowUpPhoneChat.groupBy({
            by: ['status'],
            where: phoneWhere,
            _count: { _all: true },
          }),
        ])
      : [[], []];
    const counts: Partial<Record<ResultStatus, number>> = {};
    for (const group of [...groups, ...phoneGroups]) {
      if (!group.status) continue;
      const key = group.status as ResultStatus;
      counts[key] = (counts[key] ?? 0) + group._count._all;
    }
    const countOf = (list: typeof groups | typeof phoneGroups) =>
      list
        .filter((group) => !status || group.status === status)
        .reduce((total, group) => total + group._count._all, 0);
    const appListed = countOf(groups);
    const skip = (page - 1) * PAGE_SIZE;

    const [rows, phoneRows] = runToken
      ? await Promise.all([
          skip < appListed
            ? this.prisma.chatFollowUpResult.findMany({
                where: status ? { ...where, status } : where,
                orderBy: { conversationId: 'asc' },
                skip,
                take: PAGE_SIZE,
                include: {
                  conversation: {
                    select: { peerName: true, peerPhone: true },
                  },
                },
              })
            : [],
          skip + PAGE_SIZE > appListed
            ? this.prisma.chatFollowUpPhoneChat.findMany({
                where: status ? { ...phoneWhere, status } : phoneWhere,
                orderBy: { peerJid: 'asc' },
                skip: Math.max(0, skip - appListed),
                take: Math.min(PAGE_SIZE, skip + PAGE_SIZE - appListed),
              })
            : [],
        ])
      : [[], []];

    return {
      config: {
        prompt: config.prompt,
        interval_hours: config.intervalHours,
        enabled: config.enabled,
        next_run_at: config.nextRunAt,
        last_run_at: config.lastRunAt,
        last_error: config.lastError,
        running,
        queued: Boolean(config.requestedAt),
      },
      results: [
        ...rows.map((row) => ({
          conversation_id: row.conversationId,
          source: 'app' as const,
          peer_name: row.conversation.peerName,
          peer_phone: row.conversation.peerPhone,
          status: row.status,
          reason: row.reason,
          message: row.message,
          checked_at: row.checkedAt,
        })),
        ...phoneRows.map((row) => ({
          conversation_id: `${PHONE_PREFIX}${row.peerJid}`,
          source: 'phone' as const,
          peer_name: row.peerName,
          peer_phone: row.peerPhone,
          status: row.status as ResultStatus,
          reason: row.reason ?? '',
          message: row.message,
          checked_at: row.checkedAt,
          messages: storedMessages(row.messages).map((message) => ({
            role: message.from_me ? 'assistant' : 'user',
            content: message.text,
            created_at: message.at,
          })),
        })),
      ],
      total: countOfAll(groups) + countOfAll(phoneGroups),
      filtered_total: appListed + countOf(phoneGroups),
      ai_ready: Boolean(this.geminiKey()),
      counts,
      page_size: PAGE_SIZE,
      phone_import: phoneImport,
    };
  }

  async importPhoneChats(userId: string, phoneNumberId: string) {
    await this.number(userId, phoneNumberId);
    await this.importer.start(userId, phoneNumberId);
    return this.get(userId, phoneNumberId, 1);
  }

  async save(userId: string, phoneNumberId: string, settings: Settings) {
    const number = await this.number(userId, phoneNumberId);
    if (!number.phoneNumber)
      throw apiError(HttpStatus.CONFLICT, 'Link this WhatsApp number first');
    if (settings.enabled && number.chatAgent?.status !== 'active') {
      throw apiError(
        HttpStatus.CONFLICT,
        'Activate the chat agent on this number before enabling automatic follow-ups',
      );
    }
    const nextRunAt = settings.enabled
      ? new Date(Date.now() + settings.intervalHours * HOUR_MS)
      : null;
    await this.prisma.chatFollowUp.upsert({
      where: { phoneNumberId },
      create: { phoneNumberId, ...settings, nextRunAt },
      update: {
        ...settings,
        nextRunAt,
        revision: { increment: 1 },
        requestedAt: null,
        lastError: null,
      },
    });
    return this.get(userId, phoneNumberId, 1);
  }

  async requestReview(userId: string, phoneNumberId: string) {
    await this.number(userId, phoneNumberId);
    const config = await this.prisma.chatFollowUp.findUnique({
      where: { phoneNumberId },
    });
    if (!config)
      throw apiError(HttpStatus.CONFLICT, 'Save follow-up instructions first');
    const now = new Date();
    const queued = await this.prisma.chatFollowUp.updateMany({
      where: { phoneNumberId, requestedAt: null, ...this.available(now) },
      data: { requestedAt: now, lastError: null },
    });
    if (queued.count) void this.tick(phoneNumberId);
    return this.get(userId, phoneNumberId, 1);
  }

  // The owner approves one draft from a preview, optionally edited, and it goes
  // out now. Same quota and WhatsApp path as automatic follow-ups; marks the
  // customer message as followed up so the schedule won't send a second one.
  async sendDraft(
    userId: string,
    phoneNumberId: string,
    conversationId: string,
    edited?: string,
  ) {
    await this.number(userId, phoneNumberId);
    const config = await this.prisma.chatFollowUp.findUnique({
      where: { phoneNumberId },
    });
    if (config?.leaseUntil && config.leaseUntil.getTime() > Date.now())
      throw apiError(
        HttpStatus.CONFLICT,
        'Wait for the current review to finish',
      );
    if (conversationId.startsWith(PHONE_PREFIX))
      return this.sendPhoneDraft(
        userId,
        phoneNumberId,
        conversationId.slice(PHONE_PREFIX.length),
        edited,
      );
    const key = { phoneNumberId, conversationId };
    const row = await this.prisma.chatFollowUpResult.findUnique({
      where: { phoneNumberId_conversationId: key },
      include: {
        conversation: {
          include: { messages: { orderBy: { seq: 'desc' }, take: 1 } },
        },
      },
    });
    const thread = row?.conversation;
    if (
      !row ||
      thread?.userId !== userId ||
      thread.phoneNumberId !== phoneNumberId
    )
      throw apiError(HttpStatus.NOT_FOUND, 'Follow-up not found');
    if (row.status !== 'draft' || !row.message)
      throw apiError(HttpStatus.CONFLICT, 'This follow-up is not a draft');
    const message = (edited ?? row.message).trim();
    if (!message || message.length > MAX_FOLLOW_UP_MESSAGE)
      throw apiError(
        HttpStatus.BAD_REQUEST,
        `Enter a message of up to ${MAX_FOLLOW_UP_MESSAGE.toLocaleString('en-US')} characters`,
      );
    if (!/@(?:s\.whatsapp\.net|lid)$/.test(thread.peerJid))
      throw apiError(HttpStatus.CONFLICT, 'Follow-ups are for direct chats');
    const latest = thread.messages[0];
    if (latest && latest.role === 'user' && latest.createdAt > row.checkedAt)
      throw apiError(
        HttpStatus.CONFLICT,
        'The customer wrote again after this draft. Run a new preview first.',
      );

    const agent = await this.findAgent(userId, phoneNumberId);
    if (!agent || agent.status !== 'active')
      throw apiError(
        HttpStatus.CONFLICT,
        'Activate the chat agent on this number to send follow-ups',
      );
    if (agent.phoneNumber?.status !== 'connected')
      throw apiError(
        HttpStatus.CONFLICT,
        'Reconnect the WhatsApp number to send follow-ups',
      );

    const claimed = await this.prisma.chatFollowUpResult.updateMany({
      where: { ...key, runToken: row.runToken, status: 'draft' },
      data: { status: 'sending', message },
    });
    if (!claimed.count)
      throw apiError(HttpStatus.CONFLICT, 'This follow-up is not a draft');
    const latestUser = await this.prisma.chatMessage.findFirst({
      where: { conversationId, role: 'user' },
      orderBy: { seq: 'desc' },
      select: { seq: true },
    });

    let outcome: Awaited<
      ReturnType<ChatResponderService['sendWithFollowUpQuota']>
    >;
    try {
      outcome = await this.responder.sendWithFollowUpQuota(agent, async () => {
        await this.whatsapp.sendText(
          userId,
          phoneNumberId,
          thread.peerJid,
          message,
        );
        return true;
      });
    } catch (error) {
      const disconnected = error instanceof NumberNotConnectedError;
      await this.prisma.chatFollowUpResult.updateMany({
        where: key,
        data: disconnected
          ? { status: 'draft' }
          : {
              status: 'failed',
              reason: 'WhatsApp delivery could not be confirmed.',
              attemptedUserSeq: latestUser?.seq,
            },
      });
      throw apiError(
        disconnected ? HttpStatus.CONFLICT : HttpStatus.BAD_GATEWAY,
        disconnected
          ? 'Reconnect the WhatsApp number to send follow-ups'
          : 'WhatsApp delivery could not be confirmed',
      );
    }
    if (outcome !== 'sent') {
      await this.prisma.chatFollowUpResult.updateMany({
        where: key,
        data: { status: 'draft' },
      });
      throw apiError(
        HttpStatus.CONFLICT,
        'The follow-up could not be sent. Try again.',
      );
    }

    await appendMessage(
      this.prisma,
      conversationId,
      'assistant',
      message,
      undefined,
      agent.id,
    ).catch(() => {
      this.logger.error(
        `Could not record sent follow-up on conversation ${conversationId}`,
      );
    });
    await this.prisma.chatFollowUpResult.updateMany({
      where: key,
      data: {
        status: 'sent',
        reason: row.reason,
        attemptedUserSeq: latestUser?.seq,
      },
    });
  }

  private available(now: Date) {
    return { OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }] };
  }

  private async tick(requestedNumberId?: string) {
    if (this.active || this.stopping) return;
    this.active = true;
    try {
      const now = new Date();
      const manual = { requestedAt: { not: null } };
      const due = {
        AND: [
          this.available(now),
          requestedNumberId
            ? { ...manual, phoneNumberId: requestedNumberId }
            : { OR: [manual, { enabled: true, nextRunAt: { lte: now } }] },
        ],
        phoneNumber: { user: { blockedAt: null } },
      } satisfies Prisma.ChatFollowUpWhereInput;
      const candidate = await this.prisma.chatFollowUp.findFirst({
        where: due,
        orderBy: [
          { requestedAt: { sort: 'asc', nulls: 'last' } },
          { nextRunAt: 'asc' },
        ],
        include: { phoneNumber: { select: { userId: true } } },
      });
      if (!candidate) return;
      const token = randomUUID();
      const claimed = await this.prisma.chatFollowUp.updateMany({
        where: {
          ...due,
          phoneNumberId: candidate.phoneNumberId,
          revision: candidate.revision,
          requestedAt: candidate.requestedAt,
        },
        data: {
          leaseToken: token,
          leaseUntil: new Date(Date.now() + LEASE_MS),
        },
      });
      if (claimed.count) {
        await this.run({
          ...candidate,
          token,
          userId: candidate.phoneNumber.userId,
          manual: Boolean(candidate.requestedAt),
        });
      }
    } catch (error) {
      this.logger.error(
        'Could not process follow-up queue',
        error instanceof Error ? error.name : undefined,
      );
    } finally {
      this.active = false;
    }
  }

  private scope(job: Job) {
    return {
      phoneNumberId: job.phoneNumberId,
      revision: job.revision,
      leaseToken: job.token,
    };
  }

  private findAgent(userId: string, phoneNumberId: string) {
    return this.prisma.chatAgent.findFirst({
      where: { userId, phoneNumberId },
      select: {
        id: true,
        userId: true,
        agentName: true,
        systemPrompt: true,
        status: true,
        user: { select: { email: true } },
        phoneNumber: { select: { phoneNumber: true, status: true } },
      },
    });
  }

  private async run(job: Job) {
    let lastError: string | null = null;
    try {
      const agent = await this.findAgent(job.userId, job.phoneNumberId);
      const key = this.geminiKey();
      if (!key) throw new ReviewError('The AI review provider is unavailable');
      if (!job.manual && agent?.status !== 'active')
        throw new ReviewError('The chat agent on this number is inactive');
      if (!job.manual && agent?.phoneNumber?.status !== 'connected')
        throw new ReviewError(
          'Reconnect the WhatsApp number to send follow-ups',
        );

      const review = createFollowUpReviewer(
        key,
        agent?.systemPrompt ?? '',
        job.prompt,
        this.config.get<string>('GEMINI_FOLLOW_UP_MODEL')?.trim() || undefined,
      );
      let cursor: string | undefined;
      while (!this.stopping) {
        const threads: Thread[] = await this.prisma.chatConversation.findMany({
          where: {
            userId: job.userId,
            phoneNumberId: job.phoneNumberId,
            id: cursor ? { gt: cursor } : undefined,
          },
          orderBy: { id: 'asc' },
          take: PAGE_SIZE,
          include: {
            messages: { orderBy: { seq: 'desc' }, take: CHAT_HISTORY_SIZE },
            followUpResults: { where: { phoneNumberId: job.phoneNumberId } },
          },
        });
        if (!threads.length) break;
        for (
          let offset = 0;
          offset < threads.length;
          offset += REVIEW_CONCURRENCY
        ) {
          if (this.stopping || !(await this.renewLease(job))) return;
          const batch = threads.slice(offset, offset + REVIEW_CONCURRENCY);
          await Promise.all(
            batch.map((thread) =>
              this.reviewThread(job, thread, review, agent),
            ),
          );
        }
        cursor = threads[threads.length - 1].id;
      }
      await this.reviewPhoneChats(job, review, agent);
    } catch (error) {
      lastError =
        error instanceof ReviewError
          ? error.message
          : 'Review could not finish. Run another review to retry.';
      if (!(error instanceof ReviewError))
        this.logger.error(
          'Follow-up review failed',
          error instanceof Error ? error.name : undefined,
        );
    } finally {
      const now = new Date();
      if (!this.stopping) {
        await this.prisma.chatFollowUp.updateMany({
          where: this.scope(job),
          data: {
            leaseToken: null,
            leaseUntil: null,
            requestedAt: job.manual ? null : undefined,
            nextRunAt: job.manual
              ? undefined
              : new Date(now.getTime() + job.intervalHours * HOUR_MS),
            lastRunToken: job.token,
            lastRunAt: now,
            lastError,
          },
        });
      }
      // Editing the settings invalidates the run but leaves its lease in place until it stops.
      await this.prisma.chatFollowUp.updateMany({
        where: { phoneNumberId: job.phoneNumberId, leaseToken: job.token },
        data: { leaseToken: null, leaseUntil: null },
      });
    }
  }

  private async store(job: Job, thread: Thread, result: ReviewResult) {
    const key = { phoneNumberId: job.phoneNumberId, conversationId: thread.id };
    const data = {
      ...result,
      runToken: job.token,
      message: result.message ?? null,
      checkedAt: new Date(),
    };
    await this.prisma.chatFollowUpResult.upsert({
      where: { phoneNumberId_conversationId: key },
      create: { ...key, ...data },
      update: data,
    });
  }

  private async reviewThread(
    job: Job,
    thread: Thread,
    review: ReturnType<typeof createFollowUpReviewer>,
    agent: Agent | null,
  ) {
    const reason = this.skipReason(thread);
    if (reason) return this.store(job, thread, { status: 'skipped', reason });

    const inbound =
      thread.messages.find((message) => message.role === 'user') ??
      (await this.prisma.chatMessage.findFirst({
        where: { conversationId: thread.id, role: 'user' },
        orderBy: { seq: 'desc' },
      }));
    if (!inbound)
      return this.store(job, thread, {
        status: 'skipped',
        reason: 'This conversation has no customer message.',
      });
    if ((thread.followUpResults[0]?.attemptedUserSeq ?? -1) >= inbound.seq) {
      return this.store(job, thread, {
        status: 'skipped',
        reason:
          'A follow-up was already attempted since the last customer message.',
      });
    }

    let decision: Awaited<ReturnType<typeof review>>;
    try {
      decision = await review(
        new Date(),
        thread.messages.toReversed(),
        thread.peerName,
      );
    } catch {
      return this.store(job, thread, {
        status: 'failed',
        reason: 'The AI could not review this conversation.',
      });
    }
    if (!decision.message || job.manual || !agent) {
      return this.store(job, thread, {
        ...decision,
        status: decision.message ? 'draft' : 'skipped',
      });
    }
    await this.store(job, thread, { ...decision, status: 'draft' });
    return this.deliver(job, thread, inbound.seq, agent, {
      reason: decision.reason,
      message: decision.message,
    });
  }

  // Keeps this run's claim on the number; false once it lost it (the settings
  // changed, another server took over, or the account was blocked).
  private async renewLease(job: Job) {
    const lease = await this.prisma.chatFollowUp.updateMany({
      where: {
        ...this.scope(job),
        leaseUntil: { gt: new Date() },
        phoneNumber: { user: { blockedAt: null } },
      },
      data: { leaseUntil: new Date(Date.now() + LEASE_MS) },
    });
    return lease.count > 0;
  }

  // Chats imported from the phone (Import chats from WhatsApp), after the
  // number's own conversations. One that is now on the Conversations page is
  // left to that pass, so a customer never gets two follow-ups.
  private async reviewPhoneChats(
    job: Job,
    review: Review,
    agent: Agent | null,
  ) {
    const since = new Date(Date.now() - IMPORT_DAYS * DAY_MS);
    let cursor: string | undefined;
    while (!this.stopping) {
      const rows = await this.prisma.chatFollowUpPhoneChat.findMany({
        where: {
          phoneNumberId: job.phoneNumberId,
          lastMessageAt: { gte: since },
          peerJid: cursor ? { gt: cursor } : undefined,
        },
        orderBy: { peerJid: 'asc' },
        take: PAGE_SIZE,
      });
      if (!rows.length) return;
      cursor = rows[rows.length - 1].peerJid;
      const covered = await this.coveredPeers(
        job.userId,
        job.phoneNumberId,
        rows,
      );
      const open = rows.filter((row) => !covered.has(row.peerJid));
      for (let offset = 0; offset < open.length; offset += REVIEW_CONCURRENCY) {
        if (this.stopping || !(await this.renewLease(job))) return;
        await Promise.all(
          open
            .slice(offset, offset + REVIEW_CONCURRENCY)
            .map((row) => this.reviewPhoneChat(job, row, review, agent)),
        );
      }
    }
  }

  // Which imported chats also have a thread on the Conversations page, under
  // either of their JIDs ("@lid" or the phone number).
  private async coveredPeers(
    userId: string,
    phoneNumberId: string,
    rows: Pick<PhoneChat, 'peerJid' | 'altJid'>[],
  ) {
    const jids = rows.flatMap((row) =>
      row.altJid ? [row.peerJid, row.altJid] : [row.peerJid],
    );
    const found = await this.prisma.chatConversation.findMany({
      where: { userId, phoneNumberId, peerJid: { in: jids } },
      select: { peerJid: true },
    });
    const threads = new Set(found.map((thread) => thread.peerJid));
    return new Set(
      rows
        .filter(
          (row) =>
            threads.has(row.peerJid) ||
            (row.altJid !== null && threads.has(row.altJid)),
        )
        .map((row) => row.peerJid),
    );
  }

  private async storePhone(job: Job, peerJid: string, result: ReviewResult) {
    await this.prisma.chatFollowUpPhoneChat.updateMany({
      where: { phoneNumberId: job.phoneNumberId, peerJid },
      data: {
        runToken: job.token,
        status: result.status,
        reason: result.reason,
        message: result.message ?? null,
        checkedAt: new Date(),
      },
    });
  }

  private async reviewPhoneChat(
    job: Job,
    row: PhoneChat,
    review: Review,
    agent: Agent | null,
  ) {
    if (!row.lastCustomerAt)
      return this.storePhone(job, row.peerJid, {
        status: 'skipped',
        reason: `No customer message in the last ${IMPORT_DAYS} days.`,
      });
    if (
      row.attemptedCustomerAt &&
      row.attemptedCustomerAt >= row.lastCustomerAt
    )
      return this.storePhone(job, row.peerJid, {
        status: 'skipped',
        reason:
          'A follow-up was already attempted since the last customer message.',
      });

    let decision: Awaited<ReturnType<Review>>;
    try {
      decision = await review(
        new Date(),
        turnsOf(storedMessages(row.messages)),
        row.peerName,
      );
    } catch {
      return this.storePhone(job, row.peerJid, {
        status: 'failed',
        reason: 'The AI could not review this conversation.',
      });
    }
    if (!decision.message || job.manual || !agent) {
      return this.storePhone(job, row.peerJid, {
        ...decision,
        status: decision.message ? 'draft' : 'skipped',
      });
    }
    await this.storePhone(job, row.peerJid, { ...decision, status: 'draft' });
    return this.deliverPhone(job, row, agent, decision.message);
  }

  private async deliverPhone(
    job: Job,
    row: PhoneChat,
    agent: Agent,
    message: string,
  ) {
    const where = {
      phoneNumberId: job.phoneNumberId,
      peerJid: row.peerJid,
      runToken: job.token,
    };
    const customerAt = row.lastCustomerAt as Date;
    let outcome: Awaited<
      ReturnType<ChatResponderService['sendWithFollowUpQuota']>
    >;
    try {
      outcome = await this.responder.sendWithFollowUpQuota(agent, async () => {
        if (
          this.stopping ||
          this.responder.hasPendingReply(job.phoneNumberId, row.peerJid) ||
          (await this.coveredPeers(job.userId, job.phoneNumberId, [row])).size
        )
          return false;
        const claim = await this.prisma.chatFollowUpPhoneChat.updateMany({
          where: {
            ...where,
            lastMessageAt: row.lastMessageAt,
            OR: [
              { attemptedCustomerAt: null },
              { attemptedCustomerAt: { lt: customerAt } },
            ],
            phoneNumber: {
              userId: job.userId,
              status: 'connected',
              user: { blockedAt: null },
              chatAgent: { id: agent.id, status: 'active' },
              followUp: {
                ...this.scope(job),
                enabled: true,
                leaseUntil: { gt: new Date() },
              },
            },
          },
          data: { status: 'sending', attemptedCustomerAt: customerAt },
        });
        if (!claim.count) return false;
        await this.whatsapp.sendText(
          job.userId,
          job.phoneNumberId,
          row.peerJid,
          message,
        );
        return true;
      });
    } catch (error) {
      const disconnected = error instanceof NumberNotConnectedError;
      await this.prisma.chatFollowUpPhoneChat.updateMany({
        where,
        data: {
          status: 'failed',
          reason: disconnected
            ? 'Reconnect the WhatsApp number to send this follow-up.'
            : 'WhatsApp delivery could not be confirmed.',
          attemptedCustomerAt: disconnected
            ? row.attemptedCustomerAt
            : undefined,
        },
      });
      return;
    }
    if (outcome !== 'sent') {
      return this.storePhone(job, row.peerJid, {
        status: 'skipped',
        reason:
          'The conversation or follow-up settings changed before sending.',
      });
    }
    await this.recordPhoneSent(job.phoneNumberId, row.peerJid, message);
  }

  // The sent follow-up joins the stored chat, so the next review sees it.
  private async recordPhoneSent(
    phoneNumberId: string,
    peerJid: string,
    text: string,
    extra: Prisma.ChatFollowUpPhoneChatUpdateManyMutationInput = {},
  ) {
    const row = await this.prisma.chatFollowUpPhoneChat.findUnique({
      where: { phoneNumberId_peerJid: { phoneNumberId, peerJid } },
      select: { messages: true },
    });
    const now = new Date();
    const messages = [
      ...storedMessages(row?.messages ?? []),
      {
        id: `follow-up-${now.getTime()}`,
        from_me: true,
        text,
        at: now.toISOString(),
      },
    ].slice(-MAX_MESSAGES);
    await this.prisma.chatFollowUpPhoneChat.updateMany({
      where: { phoneNumberId, peerJid },
      data: {
        ...extra,
        messages: messages,
        lastMessageAt: now,
        status: 'sent',
      },
    });
  }

  // An owner-approved draft for an imported chat (see sendDraft).
  private async sendPhoneDraft(
    userId: string,
    phoneNumberId: string,
    peerJid: string,
    edited?: string,
  ) {
    const row = await this.prisma.chatFollowUpPhoneChat.findUnique({
      where: { phoneNumberId_peerJid: { phoneNumberId, peerJid } },
    });
    if (!row) throw apiError(HttpStatus.NOT_FOUND, 'Follow-up not found');
    if (row.status !== 'draft' || !row.message)
      throw apiError(HttpStatus.CONFLICT, 'This follow-up is not a draft');
    const message = (edited ?? row.message).trim();
    if (!message || message.length > MAX_FOLLOW_UP_MESSAGE)
      throw apiError(
        HttpStatus.BAD_REQUEST,
        `Enter a message of up to ${MAX_FOLLOW_UP_MESSAGE.toLocaleString('en-US')} characters`,
      );
    if ((await this.coveredPeers(userId, phoneNumberId, [row])).size)
      throw apiError(
        HttpStatus.CONFLICT,
        'This customer has written since. Run a new preview first.',
      );
    const agent = await this.findAgent(userId, phoneNumberId);
    if (!agent || agent.status !== 'active')
      throw apiError(
        HttpStatus.CONFLICT,
        'Activate the chat agent on this number to send follow-ups',
      );
    if (agent.phoneNumber?.status !== 'connected')
      throw apiError(
        HttpStatus.CONFLICT,
        'Reconnect the WhatsApp number to send follow-ups',
      );

    const where = { phoneNumberId, peerJid };
    const claimed = await this.prisma.chatFollowUpPhoneChat.updateMany({
      where: {
        ...where,
        runToken: row.runToken,
        status: 'draft',
        lastMessageAt: row.lastMessageAt,
      },
      data: { status: 'sending', message },
    });
    if (!claimed.count)
      throw apiError(HttpStatus.CONFLICT, 'This follow-up is not a draft');

    let outcome: Awaited<
      ReturnType<ChatResponderService['sendWithFollowUpQuota']>
    >;
    try {
      outcome = await this.responder.sendWithFollowUpQuota(agent, async () => {
        await this.whatsapp.sendText(userId, phoneNumberId, peerJid, message);
        return true;
      });
    } catch (error) {
      const disconnected = error instanceof NumberNotConnectedError;
      await this.prisma.chatFollowUpPhoneChat.updateMany({
        where,
        data: disconnected
          ? { status: 'draft' }
          : {
              status: 'failed',
              reason: 'WhatsApp delivery could not be confirmed.',
              attemptedCustomerAt: row.lastCustomerAt,
            },
      });
      throw apiError(
        disconnected ? HttpStatus.CONFLICT : HttpStatus.BAD_GATEWAY,
        disconnected
          ? 'Reconnect the WhatsApp number to send follow-ups'
          : 'WhatsApp delivery could not be confirmed',
      );
    }
    if (outcome !== 'sent') {
      await this.prisma.chatFollowUpPhoneChat.updateMany({
        where,
        data: { status: 'draft' },
      });
      throw apiError(
        HttpStatus.CONFLICT,
        'The follow-up could not be sent. Try again.',
      );
    }
    await this.recordPhoneSent(phoneNumberId, peerJid, message, {
      attemptedCustomerAt: row.lastCustomerAt,
    });
  }

  private skipReason(thread: Thread) {
    if (!/@(?:s\.whatsapp\.net|lid)$/.test(thread.peerJid))
      return 'Follow-ups are available for direct chats.';
    if (thread.status !== 'open') return 'This conversation is closed.';
    if (!thread.aiReplyEnabled || thread.needsAttention)
      return 'AI replies are paused for this conversation.';
    return null;
  }

  private async deliver(
    job: Job,
    thread: Thread,
    inboundSeq: number,
    agent: Agent,
    decision: { reason: string; message: string },
  ) {
    const where = {
      phoneNumberId: job.phoneNumberId,
      conversationId: thread.id,
      runToken: job.token,
    };
    let reserved = false;
    let outcome: Awaited<
      ReturnType<ChatResponderService['sendWithFollowUpQuota']>
    >;
    try {
      outcome = await this.responder.sendWithFollowUpQuota(agent, async () => {
        if (
          this.stopping ||
          this.responder.hasPendingReply(job.phoneNumberId, thread.peerJid)
        )
          return false;
        const claim = await this.prisma.chatFollowUpResult.updateMany({
          where: {
            ...where,
            OR: [
              { attemptedUserSeq: null },
              { attemptedUserSeq: { lt: inboundSeq } },
            ],
            followUp: {
              ...this.scope(job),
              enabled: true,
              leaseUntil: { gt: new Date() },
              phoneNumber: {
                userId: job.userId,
                status: 'connected',
                user: { blockedAt: null },
                chatAgent: { id: agent.id, status: 'active' },
              },
            },
            conversation: {
              userId: job.userId,
              phoneNumberId: job.phoneNumberId,
              status: 'open',
              aiReplyEnabled: true,
              needsAttention: false,
              messageCount: thread.messageCount,
              lastMessageAt: thread.lastMessageAt,
              messages: { none: { seq: { gt: thread.messages[0].seq } } },
            },
          },
          data: { attemptedUserSeq: inboundSeq, status: 'sending' },
        });
        reserved = Boolean(claim.count);
        if (!reserved) return false;
        if (
          this.stopping ||
          this.responder.hasPendingReply(job.phoneNumberId, thread.peerJid)
        ) {
          await this.prisma.chatFollowUpResult.updateMany({
            where,
            data: {
              attemptedUserSeq:
                thread.followUpResults[0]?.attemptedUserSeq ?? null,
            },
          });
          return false;
        }
        await this.whatsapp.sendText(
          job.userId,
          job.phoneNumberId,
          thread.peerJid,
          decision.message,
        );
        return true;
      });
    } catch (error) {
      const disconnected = error instanceof NumberNotConnectedError;
      await this.prisma.chatFollowUpResult.updateMany({
        where,
        data: {
          status: 'failed',
          reason: disconnected
            ? 'Reconnect the WhatsApp number to send this follow-up.'
            : 'WhatsApp delivery could not be confirmed.',
          attemptedUserSeq:
            disconnected && reserved
              ? (thread.followUpResults[0]?.attemptedUserSeq ?? null)
              : undefined,
        },
      });
      return;
    }

    if (outcome !== 'sent') {
      return this.store(job, thread, {
        status: 'skipped',
        reason:
          'The conversation or follow-up settings changed before sending.',
      });
    }

    await appendMessage(
      this.prisma,
      thread.id,
      'assistant',
      decision.message,
      undefined,
      agent.id,
    ).catch(() => {
      this.logger.error(
        `Could not record sent follow-up on conversation ${thread.id}`,
      );
    });
    await this.prisma.chatFollowUpResult.updateMany({
      where,
      data: { status: 'sent' },
    });
  }
}

class ReviewError extends Error {}
