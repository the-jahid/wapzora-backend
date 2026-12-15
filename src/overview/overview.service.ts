import { Injectable } from '@nestjs/common';
import { resolvePeerPhones } from '../chat-conversations/chat-conversations.store';
import { PrismaService } from '../prisma/prisma.service';

// The dashboard's Overview page: what the account's chat agents did in the
// last 7 days (today and the 6 days before it, in the viewer's time zone),
// the 7 days before that for comparison, and how far setup has got.

const DAYS = 7;
const RECENT = 20;
const PREVIEW_CHARS = 140;

export function validTimeZone(tz: string | undefined): string {
  if (!tz || tz.length > 64) return 'UTC';
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

type Totals = {
  replies: bigint;
  replies_prev: bigint;
  incoming: bigint;
  active: bigint;
  active_prev: bigint;
};

type Window = { cur_start: Date; prev_start: Date; today: string };

@Injectable()
export class OverviewService {
  constructor(private readonly prisma: PrismaService) {}

  async get(userId: string, tz: string) {
    // The window starts at local midnight 6 days ago, so the chart's 7 bars are
    // whole days and today is the last one.
    const [win] = await this.prisma.$queryRaw<Window[]>`
      SELECT
        (date_trunc('day', now() AT TIME ZONE ${tz}) - interval '6 days') AT TIME ZONE ${tz} AS cur_start,
        (date_trunc('day', now() AT TIME ZONE ${tz}) - interval '13 days') AT TIME ZONE ${tz} AS prev_start,
        to_char(now() AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS today`;
    const { cur_start: curStart, prev_start: prevStart } = win;

    const [
      totalsRows,
      dayRows,
      contacts,
      contactsPrev,
      orders,
      ordersPrev,
      newOrders,
      aiOff,
      recentRows,
      numbers,
      agents,
      knowledgeBases,
      tools,
      followUps,
      groups,
    ] = await Promise.all([
      this.prisma.$queryRaw<Totals[]>`
        SELECT
          count(*) FILTER (WHERE m.role = 'assistant' AND m.created_at >= ${curStart}) AS replies,
          count(*) FILTER (WHERE m.role = 'assistant' AND m.created_at < ${curStart}) AS replies_prev,
          count(*) FILTER (WHERE m.role = 'user' AND m.created_at >= ${curStart}) AS incoming,
          count(DISTINCT m.conversation_id) FILTER (WHERE m.created_at >= ${curStart}) AS active,
          count(DISTINCT m.conversation_id) FILTER (WHERE m.created_at < ${curStart}) AS active_prev
        FROM chat_messages m
        JOIN chat_conversations c ON c.id = m.conversation_id
        WHERE c.user_id = ${userId} AND m.created_at >= ${prevStart}`,
      this.prisma.$queryRaw<{ day: string; replies: bigint; incoming: bigint }[]>`
        SELECT
          to_char(m.created_at AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day,
          count(*) FILTER (WHERE m.role = 'assistant') AS replies,
          count(*) FILTER (WHERE m.role = 'user') AS incoming
        FROM chat_messages m
        JOIN chat_conversations c ON c.id = m.conversation_id
        WHERE c.user_id = ${userId} AND m.created_at >= ${curStart}
        GROUP BY 1`,
      this.prisma.chatConversation.count({
        where: { userId, createdAt: { gte: curStart } },
      }),
      this.prisma.chatConversation.count({
        where: { userId, createdAt: { gte: prevStart, lt: curStart } },
      }),
      this.prisma.order.count({
        where: { userId, createdAt: { gte: curStart } },
      }),
      this.prisma.order.count({
        where: { userId, createdAt: { gte: prevStart, lt: curStart } },
      }),
      this.prisma.order.count({ where: { userId, status: 'new' } }),
      this.prisma.chatConversation.count({
        where: { userId, aiReplyEnabled: false, status: 'open' },
      }),
      this.prisma.$queryRaw<
        {
          id: string;
          phone_number_id: string | null;
          peer_jid: string;
          peer_phone: string | null;
          peer_name: string | null;
          ai_reply_enabled: boolean;
          last_message_role: string | null;
          last_message_at: Date;
          preview: string | null;
        }[]
      >`
        SELECT c.id, c.phone_number_id, c.peer_jid, c.peer_phone, c.peer_name,
               c.ai_reply_enabled, c.last_message_role, c.last_message_at,
               left(lm.content, ${PREVIEW_CHARS}) AS preview
        FROM chat_conversations c
        LEFT JOIN LATERAL (
          SELECT content FROM chat_messages
          WHERE conversation_id = c.id ORDER BY seq DESC LIMIT 1
        ) lm ON true
        WHERE c.user_id = ${userId} AND c.last_message_at IS NOT NULL
        ORDER BY c.last_message_at DESC
        LIMIT ${RECENT}`,
      this.prisma.phoneNumber.findMany({
        where: { userId, phoneNumber: { not: null } },
        select: { status: true },
      }),
      this.prisma.chatAgent.findMany({
        where: { userId },
        select: {
          status: true,
          orderEnabled: true,
          humanInterventionEnabled: true,
          websiteEnabled: true,
          _count: { select: { knowledgeBases: true } },
        },
      }),
      this.prisma.knowledgeBase.count({ where: { userId } }),
      this.prisma.tool.count({ where: { userId, isSystem: false } }),
      this.prisma.chatFollowUp.count({
        where: { enabled: true, phoneNumber: { userId } },
      }),
      this.prisma.aiGroup.count({ where: { phoneNumber: { userId } } }),
    ]);

    const totals = totalsRows[0];
    const byDay = new Map(dayRows.map((row) => [row.day, row]));
    const days: { date: string; replies: number; incoming: number }[] = [];
    const [y, mo, d] = win.today.split('-').map(Number);
    for (let i = DAYS - 1; i >= 0; i--) {
      const date = new Date(Date.UTC(y, mo - 1, d - i)).toISOString().slice(0, 10);
      const row = byDay.get(date);
      days.push({
        date,
        replies: Number(row?.replies ?? 0),
        incoming: Number(row?.incoming ?? 0),
      });
    }

    const resolved = await resolvePeerPhones(
      this.prisma,
      recentRows.map((row) => ({
        ...row,
        phoneNumberId: row.phone_number_id,
        peerJid: row.peer_jid,
        peerPhone: row.peer_phone,
      })),
    );

    return {
      time_zone: tz,
      days,
      replies: Number(totals?.replies ?? 0),
      replies_prev: Number(totals?.replies_prev ?? 0),
      incoming: Number(totals?.incoming ?? 0),
      active_conversations: Number(totals?.active ?? 0),
      active_conversations_prev: Number(totals?.active_prev ?? 0),
      new_contacts: contacts,
      new_contacts_prev: contactsPrev,
      orders,
      orders_prev: ordersPrev,
      new_orders: newOrders,
      ai_off_conversations: aiOff,
      recent: resolved.map((row) => ({
        id: row.id,
        peer_name: row.peer_name,
        peer_phone: row.peerPhone,
        ai_reply_enabled: row.ai_reply_enabled,
        last_message_role: row.last_message_role,
        last_message_at: row.last_message_at,
        preview: row.preview,
      })),
      setup: {
        phone_numbers: numbers.length,
        phone_numbers_connected: numbers.filter((n) => n.status === 'connected').length,
        chat_agents: agents.length,
        chat_agents_active: agents.filter((a) => a.status === 'active').length,
        knowledge_bases: knowledgeBases,
        knowledge_bases_attached: agents.some((a) => a._count.knowledgeBases > 0),
        tools,
        order_taking: agents.some((a) => a.orderEnabled),
        human_intervention: agents.some((a) => a.humanInterventionEnabled),
        website_reading: agents.some((a) => a.websiteEnabled),
        follow_ups: followUps > 0,
        ai_groups: groups,
      },
    };
  }
}
