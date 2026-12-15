import { HttpStatus, Injectable, Logger, Optional } from '@nestjs/common';
import { Prisma } from '../generated/prisma/client';
import { apiError } from '../chat-agents/chat-agents.types';
import { ChatMemoryService } from '../chat-memory/chat-memory.service';
import { PrismaService } from '../prisma/prisma.service';
import { isGroupJid } from '../whatsapp/group-chat';
import {
  NumberNotConnectedError,
  WhatsAppService,
} from '../whatsapp/whatsapp.service';
import { appendMessage, resolvePeerPhones } from './chat-conversations.store';
import {
  ConversationFilter,
  ConversationUpdate,
  toMessageResource,
  toResource,
} from './chat-conversations.types';

// The saved WhatsApp threads of the Go server's internal/chatconversations:
// the reply path writes them, this reads them, closes or deletes one, and
// sends a message on one from the dashboard. Every query is scoped to the
// signed-in user, so somebody else's id simply isn't found.
@Injectable()
export class ChatConversationsService {
  private readonly logger = new Logger(ChatConversationsService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsapp: WhatsAppService,
    @Optional() private readonly memory?: ChatMemoryService,
  ) {}

  // One page of the user's threads: every "Human needed" one first (user ask
  // 2026-11-29), then most recently active first. A thread that was never
  // written to sorts last.
  async list(
    userId: string,
    filter: ConversationFilter,
    page: number,
    limit: number,
  ) {
    const where = whereFor(userId, filter);
    const [total, rows] = await Promise.all([
      this.prisma.chatConversation.count({ where }),
      this.prisma.chatConversation.findMany({
        where,
        orderBy: [
          { needsAttention: 'desc' },
          { lastMessageAt: { sort: 'desc', nulls: 'last' } },
          { createdAt: 'desc' },
          { id: 'desc' },
        ],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    const resolved = await resolvePeerPhones(this.prisma, rows);
    return { total, conversations: resolved.map((row) => toResource(row)) };
  }

  // A short text that changes whenever a listing with this filter would: a new
  // message, a thread changed, added or deleted. A page that re-reads its list on
  // a timer asks this first, and leaves the list alone while it stays the same.
  async version(userId: string, filter: ConversationFilter) {
    const { _count, _max } = await this.prisma.chatConversation.aggregate({
      where: whereFor(userId, filter),
      _count: true,
      _max: { updatedAt: true },
    });
    return `${_count}:${_max.updatedAt?.getTime() ?? 0}`;
  }

  // One thread with its whole transcript, or only the messages after afterSeq
  // for a page that already has the earlier ones.
  async get(userId: string, id: string, afterSeq?: number) {
    const row = await this.prisma.chatConversation.findFirst({
      where: { id, userId },
      include: {
        messages: {
          where: afterSeq === undefined ? undefined : { seq: { gt: afterSeq } },
          orderBy: { seq: 'asc' },
        },
      },
    });
    if (!row) throw notFound();
    const [resolved] = await resolvePeerPhones(this.prisma, [row]);
    return toResource(resolved, row.messages);
  }

  // Closing is bookkeeping for whoever reads the inbox; it doesn't stop the
  // agent answering. Switching the AI off does, for this contact only. On a
  // group's thread the switch is the group's, the one on the Groups page.
  async update(userId: string, id: string, update: ConversationUpdate) {
    if (update.aiReplyEnabled !== undefined) {
      const thread = await this.prisma.chatConversation.findFirst({
        where: { id, userId },
        select: { phoneNumberId: true, peerJid: true },
      });
      if (thread?.phoneNumberId && isGroupJid(thread.peerJid)) {
        await this.whatsapp.setGroupAi(
          userId,
          thread.phoneNumberId,
          thread.peerJid,
          update.aiReplyEnabled,
        );
      }
    }
    const { count } = await this.prisma.chatConversation.updateMany({
      where: { id, userId },
      data: { ...update, updatedAt: new Date() },
    });
    if (count === 0) throw notFound();
    const row = await this.prisma.chatConversation.findUniqueOrThrow({
      where: { id },
    });
    const [resolved] = await resolvePeerPhones(this.prisma, [row]);
    return toResource(resolved);
  }

  async remove(userId: string, id: string) {
    const { count } = await this.prisma.chatConversation.deleteMany({
      where: { id, userId },
    });
    if (count === 0) throw notFound();
    await this.memory?.forget([id]);
  }

  // A person replying from the dashboard. The message goes out on the
  // thread's number to the JID the contact wrote from, and is saved with the
  // 'assistant' role: to the contact it's the same party speaking. The AI is
  // left as it is (only the conversation's switch turns it off);
  // ai_reply_enabled reports it, so the dashboard's switch stays right.
  async send(userId: string, id: string, content: string) {
    const conversation = await this.prisma.chatConversation.findFirst({
      where: { id, userId },
      include: {
        phoneNumber: { select: { chatAgent: { select: { id: true } } } },
      },
    });
    if (!conversation) throw notFound();
    // The number was removed: the history stays, but nothing can send.
    if (!conversation.phoneNumberId) {
      throw apiError(
        HttpStatus.CONFLICT,
        "this conversation's phone number is no longer connected to the account",
      );
    }

    try {
      await this.whatsapp.sendText(
        userId,
        conversation.phoneNumberId,
        conversation.peerJid,
        content,
      );
    } catch (err) {
      if (err instanceof NumberNotConnectedError) {
        throw apiError(
          HttpStatus.CONFLICT,
          'phone number is not connected; reconnect it to send messages',
        );
      }
      this.logger.error(
        `sending on conversation ${id} failed: ${(err as Error).message}`,
      );
      throw apiError(HttpStatus.BAD_GATEWAY, 'WhatsApp refused the message');
    }

    // Saved as the agent's on the number now, which then remembers it. The thread's own agent is
    // whoever answered last, which may be one that has since been replaced.
    const chatAgentId =
      conversation.phoneNumber?.chatAgent?.id ??
      conversation.chatAgentId ??
      undefined;

    // It was sent, which is what matters to the contact; failing to save the
    // copy is logged, not reported as a failed send.
    const ai_reply_enabled = conversation.aiReplyEnabled;
    try {
      return {
        ...toMessageResource(
          await appendMessage(
            this.prisma,
            id,
            'assistant',
            content,
            undefined,
            chatAgentId,
          ),
        ),
        ai_reply_enabled,
      };
    } catch (err) {
      this.logger.error(
        `saving the sent message on ${id} failed: ${(err as Error).message}`,
      );
      return {
        ...toMessageResource({
          seq: conversation.messageCount,
          role: 'assistant',
          content,
          createdAt: new Date(),
        }),
        ai_reply_enabled,
      };
    }
  }
}

function whereFor(
  userId: string,
  filter: ConversationFilter,
): Prisma.ChatConversationWhereInput {
  const where: Prisma.ChatConversationWhereInput = { userId };
  if (filter.chatAgentId) where.chatAgentId = filter.chatAgentId;
  if (filter.phoneNumberId) where.phoneNumberId = filter.phoneNumberId;
  if (filter.status) where.status = filter.status;
  if (filter.needsAttention !== undefined)
    where.needsAttention = filter.needsAttention;
  // The contact is searched by whichever of these the person typing knows.
  if (filter.search) {
    const contains = { contains: filter.search, mode: 'insensitive' as const };
    where.OR = [
      { peerJid: contains },
      { peerPhone: contains },
      { peerName: contains },
    ];
  }
  return where;
}

function notFound() {
  return apiError(HttpStatus.NOT_FOUND, 'conversation not found');
}
