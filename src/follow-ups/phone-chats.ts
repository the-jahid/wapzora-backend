import { HttpStatus, Injectable, Logger, OnModuleInit } from '@nestjs/common';
import {
  isLidUser,
  isPnUser,
  jidDecode,
  jidNormalizedUser,
  normalizeMessageContent,
  toNumber,
  type WASocket,
} from 'baileys';
import { apiError } from '../chat-agents/chat-agents.types';
import { Prisma } from '../generated/prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { mediaLabel, messageText, ownJids } from '../whatsapp/message-text';
import {
  type PhoneHistory,
  WhatsAppService,
} from '../whatsapp/whatsapp.service';

// Chats read from the phone's own WhatsApp history, for follow-ups only. They
// are kept in chat_follow_up_phone_chats: not on the Conversations page, not
// in the agent's reply memory. Only 1:1 chats with activity in the last
// IMPORT_DAYS are kept, at most MAX_MESSAGES messages each.
export const IMPORT_DAYS = 30;
export const MAX_MESSAGES = 30;
const DAY_MS = 86_400_000;
// How long history chunks are accepted after asking, and how long without any
// before the phone is taken not to answer.
const LISTEN_MS = 10 * 60_000;
const NO_ANSWER_MS = 3 * 60_000;
// A pause this long after the last chunk means the phone has finished.
const QUIET_MS = 45_000;
const MAX_TEXT = 1800;

export type StoredMessage = {
  id: string;
  from_me: boolean;
  text: string;
  at: string;
};

type ImportState = {
  requestedAt: number;
  lastChunkAt?: number;
  chats: Set<string>;
  messages: number;
  done: boolean;
};

export type ImportStatus = {
  state: 'idle' | 'waiting' | 'receiving' | 'done' | 'no_answer';
  requested_at: Date | null;
  received_chats: number;
  total_chats: number;
  last_imported_at: Date | null;
  days: number;
};

export function storedMessages(value: Prisma.JsonValue): StoredMessage[] {
  return Array.isArray(value)
    ? (value as unknown[]).filter(
        (item): item is StoredMessage =>
          !!item &&
          typeof item === 'object' &&
          typeof (item as StoredMessage).text === 'string' &&
          typeof (item as StoredMessage).at === 'string',
      )
    : [];
}

function phoneOf(...jids: (string | null | undefined)[]) {
  const pn = jids.find((jid) => jid && isPnUser(jid));
  const user = pn ? jidDecode(pn)?.user : undefined;
  return user ? `+${user}` : null;
}

@Injectable()
export class PhoneChatImporter implements OnModuleInit {
  private readonly logger = new Logger(PhoneChatImporter.name);
  private readonly imports = new Map<string, ImportState>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly whatsapp: WhatsAppService,
  ) {}

  onModuleInit() {
    this.whatsapp.onHistory((id, sock, history) =>
      this.receive(id, sock, history),
    );
  }

  async start(userId: string, phoneNumberId: string) {
    const current = this.imports.get(phoneNumberId);
    if (
      current &&
      this.stateOf(current) !== 'done' &&
      this.stateOf(current) !== 'no_answer'
    )
      return;
    const agent = await this.prisma.chatAgent.findFirst({
      where: { userId, phoneNumberId },
      select: { status: true },
    });
    if (agent?.status !== 'active')
      throw apiError(
        HttpStatus.CONFLICT,
        'Activate the chat agent on this number before importing chats',
      );
    await this.whatsapp.requestPhoneHistory(
      userId,
      phoneNumberId,
      IMPORT_DAYS,
      LISTEN_MS,
    );
    this.imports.set(phoneNumberId, {
      requestedAt: Date.now(),
      chats: new Set(),
      messages: 0,
      done: false,
    });
  }

  private stateOf(run: ImportState): ImportStatus['state'] {
    const now = Date.now();
    if (!run.lastChunkAt)
      return now - run.requestedAt < NO_ANSWER_MS ? 'waiting' : 'no_answer';
    return run.done || now - run.lastChunkAt > QUIET_MS ? 'done' : 'receiving';
  }

  async status(phoneNumberId: string): Promise<ImportStatus> {
    const run = this.imports.get(phoneNumberId);
    const stored = await this.prisma.chatFollowUpPhoneChat.aggregate({
      where: { phoneNumberId },
      _count: { _all: true },
      _max: { importedAt: true },
    });
    return {
      state: run ? this.stateOf(run) : 'idle',
      requested_at: run ? new Date(run.requestedAt) : null,
      received_chats: run?.chats.size ?? 0,
      total_chats: stored._count._all,
      last_imported_at: stored._max.importedAt,
      days: IMPORT_DAYS,
    };
  }

  // One chunk of history. Only 1:1 chats are kept, only messages with words
  // (or a media label) from the last IMPORT_DAYS, merged into what an earlier
  // import stored for the same chat.
  private async receive(id: string, sock: WASocket, history: PhoneHistory) {
    const run = this.imports.get(id);
    if (!run) return;
    run.lastChunkAt = Date.now();
    if (history.isLatest || history.progress === 100) run.done = true;

    const own = new Set(ownJids(sock));
    const cutoff = Date.now() - IMPORT_DAYS * DAY_MS;
    const alt = new Map<string, string>();
    for (const { lid, pn } of history.lidPnMappings ?? []) {
      alt.set(jidNormalizedUser(lid), jidNormalizedUser(pn));
      alt.set(jidNormalizedUser(pn), jidNormalizedUser(lid));
    }
    const names = new Map<string, string>();
    for (const contact of history.contacts) {
      const name = contact.name || contact.notify || contact.verifiedName;
      if (contact.id && name) names.set(jidNormalizedUser(contact.id), name);
    }
    for (const chat of history.chats) {
      if (chat.id && chat.name && !names.has(jidNormalizedUser(chat.id)))
        names.set(jidNormalizedUser(chat.id), chat.name);
    }

    const chats = new Map<string, StoredMessage[]>();
    for (const message of history.messages) {
      const raw = message.key?.remoteJid;
      if (!raw) continue;
      const jid = jidNormalizedUser(raw);
      if (!(isPnUser(jid) || isLidUser(jid)) || own.has(jid)) continue;
      const at = toNumber(message.messageTimestamp ?? 0) * 1000;
      if (!at || at < cutoff) continue;
      const content = normalizeMessageContent(message.message);
      const text = messageText(content)?.trim() || mediaLabel(content);
      if (!text) continue;
      if (!message.key.fromMe && message.pushName && !names.has(jid))
        names.set(jid, message.pushName);
      const list = chats.get(jid) ?? [];
      list.push({
        id: message.key.id ?? `${at}`,
        from_me: Boolean(message.key.fromMe),
        text: text.slice(0, MAX_TEXT),
        at: new Date(at).toISOString(),
      });
      chats.set(jid, list);
    }

    for (const [jid, incoming] of chats) {
      const altJid =
        alt.get(jid) ??
        (await (
          isLidUser(jid)
            ? sock.signalRepository.lidMapping.getPNForLID(jid)
            : sock.signalRepository.lidMapping.getLIDForPN(jid)
        )
          .then((other) => (other ? jidNormalizedUser(other) : null))
          .catch(() => null));
      await this.save(id, jid, altJid, names.get(jid) ?? null, incoming);
      run.chats.add(jid);
      run.messages += incoming.length;
    }
    this.logger.log(
      `${id}: phone history chunk (type ${history.syncType ?? '?'}, ${history.messages.length} messages, ${chats.size} 1:1 chats kept)`,
    );
  }

  private async save(
    phoneNumberId: string,
    peerJid: string,
    altJid: string | null,
    peerName: string | null,
    incoming: StoredMessage[],
  ) {
    const key = { phoneNumberId_peerJid: { phoneNumberId, peerJid } };
    const existing = await this.prisma.chatFollowUpPhoneChat.findUnique({
      where: key,
      select: { messages: true },
    });
    const byId = new Map(
      storedMessages(existing?.messages ?? []).map((m) => [m.id, m]),
    );
    for (const message of incoming) byId.set(message.id, message);
    const messages = [...byId.values()]
      .sort((a, b) => a.at.localeCompare(b.at))
      .slice(-MAX_MESSAGES);
    const last = messages[messages.length - 1];
    const lastCustomer = messages.filter((m) => !m.from_me).pop();
    const data = {
      messages: messages as unknown as Prisma.InputJsonValue,
      lastMessageAt: new Date(last.at),
      lastCustomerAt: lastCustomer ? new Date(lastCustomer.at) : null,
      importedAt: new Date(),
      peerPhone: phoneOf(peerJid, altJid),
      ...(altJid && { altJid }),
      ...(peerName && { peerName }),
    };
    await this.prisma.chatFollowUpPhoneChat.upsert({
      where: key,
      create: { phoneNumberId, peerJid, ...data },
      update: data,
    });
  }
}
