import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  HttpStatus,
  Injectable,
  Logger,
  OnApplicationBootstrap,
  OnModuleDestroy,
} from '@nestjs/common';
import makeWASocket, {
  aesEncryptCTR,
  AuthenticationState,
  BaileysEventMap,
  BinaryNode,
  Browsers,
  bytesToCrockford,
  derivePairingCodeKey,
  DisconnectReason,
  downloadMediaMessage,
  fetchLatestWaWebVersion,
  generateMessageIDV2,
  generateWAMessageFromContent,
  getBinaryNodeChild,
  getCompanionPlatformId,
  isJidBroadcast,
  isJidGroup,
  isJidNewsletter,
  isLidUser,
  isPnUser,
  jidDecode,
  jidEncode,
  jidNormalizedUser,
  makeCacheableSignalKeyStore,
  normalizeMessageContent,
  proto,
  ReachoutTimelockState,
  S_WHATSAPP_NET,
  toNumber,
  WAMessage,
  WAMessageKey,
  WASocket,
  WAVersion,
} from 'baileys';
import pino from 'pino';
import { activity } from '../activity/activity';
import { heapLimitMb } from '../heap';
import {
  type OutgoingFile,
  sendsAsPhoto,
} from '../agent-files/agent-files.types';
import { ensureAgentForNumber } from '../chat-agents/auto-agent';
import { apiError } from '../chat-agents/chat-agents.types';
import { PrismaService, TX_OPTIONS } from '../prisma/prisma.service';
import { usePrismaAuthState } from './auth-state';
import { ChatResponderService } from './chat-responder.service';
import { KeyCache } from './key-cache';
import { type NumberProxy, proxyForNumber } from './proxy';
import { mediaLabel, messageText, ownJids } from './message-text';
import { withSharedAsyncStorage } from './shared-async-storage';
import { ackStatusPostsPlainly } from './status-ack';
import {
  contextInfoOf,
  type GroupSummary,
  isAddressed,
  quotesSomeoneElse,
  toGroupSummary,
  withoutTag,
} from './group-chat';
import type { IncomingMedia } from './media';
import {
  LoginRequest,
  LoginState,
  PhoneNumberResource,
  toResource,
} from './phone-number.types';

type ConnectOptions = {
  pairWith?: string; // digits only, no '+'
  onCode?: () => void;
  onError?: (err: Error) => void;
  // Called once the socket has opened or closed, whichever comes first.
  onSettled?: () => void;
};

// What led up to a socket's end, so a logout can say whether it looks like
// WhatsApp's doing or someone pressing Log out on the phone.
type DeviceTrace = {
  openedAt?: number;
  sentAt?: number;
  restriction?: string;
};

const FIRST_CODE_TIMEOUT_MS = 30_000;
// A dropped number retries after 5s, doubling while it keeps failing.
const RECONNECT_DELAY_MS = 5_000;
const MAX_RECONNECT_DELAY_MS = 5 * 60_000;
// After a restart linked numbers reopen a few at a time: on one CPU, fifty
// handshakes and offline backlogs at once starve the keepalives and WhatsApp
// drops the sockets again. A number that takes longer stops holding its slot.
const RESUME_CONCURRENCY = 5;
const RESUME_SLOT_MS = 30_000;
// Longer than any login lasts. A deploy starts the new server while the old
// one is still running its logins, so a pending row younger than this may be
// someone scanning right now, and the old server is gone by the time it passes.
const LOGIN_MAX_MS = 5 * 60_000;
// Connections a just-paired number may lose before the dashboard is told. The
// phone already says linked, so it's worth a few quick tries first.
const PAIRED_RETRIES = 3;
// WhatsApp's "rate-overlimit", answered to too many pairing code requests.
const PAIRING_RATE_LIMITED = 429;
// Baileys' own log output, off unless VERBOSE_LOGS=true.
const BAILEYS_LOG_LEVEL =
  process.env.VERBOSE_LOGS === 'true' ? 'error' : 'silent';
const VERSION_TTL_MS = 60 * 60_000;
const VERSION_FETCH_TIMEOUT_MS = 10_000;
// How long an unlink may wait for WhatsApp, connecting included.
const UNLINK_TIMEOUT_MS = 20_000;
// Close codes meaning WhatsApp no longer accepts a device's keys at all.
const KEYS_REFUSED = new Set<number>([
  DisconnectReason.badSession,
  DisconnectReason.forbidden,
  DisconnectReason.multideviceMismatch,
]);
// Messages that waited longer than this (delivered on reconnect) get no reply:
// the person has long stopped waiting, and answering a backlog looks broken.
const STALE_MESSAGE_SECONDS = 5 * 60;
// The most history (MB, compressed) the phone is asked for in one import.
const HISTORY_SIZE_LIMIT_MB = 50;

// A chunk of the phone's chat history, passed to follow-ups while importing.
export type PhoneHistory = BaileysEventMap['messaging-history.set'];
export type HistoryListener = (
  id: string,
  sock: WASocket,
  history: PhoneHistory,
) => Promise<void>;
// How often the log gets a memory line (reportMemory).
const MEMORY_REPORT_MS = 15 * 60_000;
// How often what has expired in memory is dropped (sweep).
const SWEEP_MS = 60_000;
// LID<->phone mappings kept in memory per number (two per contact). Baileys'
// own cache keeps every one for 7 days with no cap, ~1 KB a contact, and the
// history sync at link time loads the whole address book into it: megabytes
// per business number, the largest thing a number holds. Every mapping is
// also in whatsapp_auth, so one dropped here costs a database read.
const LID_CACHE_SIZE = 1_000;
// How long a number's group list is reused. Switching several groups on in a
// row, or reopening the page, mustn't ask WhatsApp each time.
const GROUP_LIST_TTL_MS = 30_000;
// The most of a quoted message handed to the agent.
const MAX_QUOTE_CHARS = 500;
// The name of someone in a group who has none set in WhatsApp.
const UNNAMED_SENDER = 'Someone';
// How long a file that went out once is sent again from the copy already on
// WhatsApp's servers. WhatsApp doesn't say how long it keeps media, so this stays
// far shorter than anyone has reported it being gone after.
const UPLOAD_REUSE_MS = 6 * 60 * 60_000;
// Uploads remembered at once. Each is a short message, not the file itself.
const UPLOAD_CACHE_SIZE = 500;
// The most photos sendAlbum puts in one WhatsApp album; a bigger set goes as
// several.
const ALBUM_MAX_PHOTOS = 30;
// A reply takes seconds to write, and the connection the message came in on
// can drop meanwhile (a reconnect wave, a keepalive miss). The reply then waits
// this long for the number to come back and goes out on the new connection,
// instead of being thrown away with the customer left unanswered.
const RESEND_WAIT_MS = 30_000;
const RESEND_POLL_MS = 500;

export class NumberNotConnectedError extends Error {
  constructor() {
    super('phone number is not connected');
  }
}

class PairingRefusedError extends Error {
  constructor(
    readonly code: number,
    text: string,
  ) {
    super(`WhatsApp refused the pairing code (${code} ${text})`);
  }
}

// One WhatsApp linked device per phone_numbers row, kept open with Baileys.
//
// A login works the way the dashboard expects from the Go server: asking for
// a QR code creates a pending row that isn't listed as a phone number until a
// phone scans it, the row disappears if nobody does (so polling it 404s and
// the dashboard asks for a fresh one), and a QR login already running is
// handed back instead of opening a second one.
@Injectable()
export class WhatsAppService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private readonly logger = new Logger(WhatsAppService.name);
  private readonly baileysLogger = pino({ level: BAILEYS_LOG_LEVEL });
  private readonly sockets = new Map<string, WASocket>();
  // Reconnects in a row that failed, by row id; cleared once one opens.
  private readonly failures = new Map<string, number>();
  // Logins still waiting for the phone, by row id.
  private readonly logins = new Map<string, LoginState>();
  // A login that linked a number the account already had moves onto that
  // number's row; the dashboard keeps polling the login's id, so it's mapped.
  private readonly relinked = new Map<string, string>();
  // Numbers whose owner asked to import the phone's chat history (follow-ups),
  // each with the timer that stops listening. Only these get history passed on.
  private readonly historyWanted = new Map<string, NodeJS.Timeout>();
  private readonly historyListeners: HistoryListener[] = [];
  private readonly traces = new WeakMap<WASocket, DeviceTrace>();
  // The proxy each socket connects through, when WA_PROXY_URL is set: its
  // media downloads must leave from the same address.
  private readonly proxies = new WeakMap<WASocket, NumberProxy>();
  // Each socket's recently used Signal keys.
  private readonly keyCaches = new WeakMap<WASocket, KeyCache>();
  // Connections made since the start, reconnects included.
  private socketsMade = 0;
  // What the last upload of each file came back as, by number and file: see
  // sendFileFrom.
  private readonly uploads = new RecentCache<{
    at: number;
    message: Uint8Array;
  }>(UPLOAD_CACHE_SIZE);
  // The groups the AI is on in, by row id. Read for every stanza a socket gets,
  // so it has to be in memory; ai_groups is what fills it.
  private readonly aiGroups = new Map<string, Set<string>>();
  private readonly groupLists = new Map<
    string,
    { at: number; groups: Promise<GroupSummary[]> }
  >();
  private shuttingDown = false;
  private version?: { value: WAVersion; at: number };

  constructor(
    private readonly prisma: PrismaService,
    private readonly responder: ChatResponderService,
  ) {}

  // Linked numbers go dead after a restart unless their sockets are reopened.
  // Runs in the background so a database problem doesn't stop the server.
  onApplicationBootstrap() {
    this.resumeSessions().catch((err: Error) =>
      this.logger.error(`resuming phone numbers failed: ${err.message}`),
    );
    this.reportMemory();
    setInterval(() => this.reportMemory(), MEMORY_REPORT_MS).unref();
    setInterval(() => this.sweep(), SWEEP_MS).unref();
  }

  // One activity line on how full the heap is and how many numbers are open,
  // so a heap that keeps growing shows up in the log hours before it runs out.
  private reportMemory() {
    const mb = (bytes: number) => Math.round(bytes / 1048576);
    const { heapUsed, rss, external, arrayBuffers } = process.memoryUsage();
    activity(
      `memory: heap ${mb(heapUsed)} of ${heapLimitMb()} MB, rss ${mb(rss)} MB, ` +
        `external ${mb(external)} MB (buffers ${mb(arrayBuffers)} MB), ` +
        `${this.sockets.size} numbers open, ${this.socketsMade} connections made, ` +
        `${this.logins.size} logins`,
    );
  }

  private sweep() {
    const now = Date.now();
    for (const sock of this.sockets.values()) {
      this.keyCaches.get(sock)?.sweep(now);
    }
    for (const [id, { at }] of this.groupLists) {
      if (now - at >= GROUP_LIST_TTL_MS) this.groupLists.delete(id);
    }
  }

  private async resumeSessions() {
    await this.dropAbandonedLogins();
    await this.resumeLinked();
    // Anything the outgoing server linked after this pass is nobody's once it
    // exits, so look again when it has gone.
    setTimeout(() => {
      if (this.shuttingDown) return;
      this.dropAbandonedLogins()
        .then(() => this.resumeLinked())
        .catch((err: Error) =>
          this.logger.error(`resuming phone numbers failed: ${err.message}`),
        );
    }, LOGIN_MAX_MS).unref();
  }

  // A login that outlived LOGIN_MAX_MS has no server behind it any more. One
  // that never linked is dropped; a linked number that was mid re-pair has no
  // keys left and stays offline until someone pairs it again.
  private async dropAbandonedLogins() {
    const abandoned = {
      status: 'pending_qr',
      updatedAt: { lt: new Date(Date.now() - LOGIN_MAX_MS) },
    };
    const unlinked = await this.prisma.phoneNumber.findMany({
      where: { ...abandoned, waJid: null },
      select: { id: true },
    });
    for (const { id } of unlinked) await this.deleteRow(id);
    await this.prisma.phoneNumber.updateMany({
      where: abandoned,
      data: { status: 'disconnected', qrCode: null },
    });
  }

  private async resumeLinked() {
    const linked = await this.prisma.phoneNumber.findMany({
      where: { waJid: { not: null }, authValues: { some: { key: 'creds' } } },
      select: { id: true },
    });
    let next = 0;
    const worker = async () => {
      while (!this.shuttingDown && next < linked.length) {
        const { id } = linked[next++];
        if (!this.sockets.has(id)) await this.connectAndWait(id);
      }
    };
    await Promise.all(Array.from({ length: RESUME_CONCURRENCY }, worker));
  }

  // Opens a linked number and resolves once it has opened or closed, or
  // after RESUME_SLOT_MS.
  private connectAndWait(id: string) {
    return new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, RESUME_SLOT_MS);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      this.connect(id, { onSettled: done }).catch((err: Error) => {
        this.logger.error(`resume ${id} failed: ${err.message}`);
        done();
      });
    });
  }

  onModuleDestroy() {
    this.shuttingDown = true;
    // A login can't survive a restart, so its user has to start again.
    for (const id of [...this.logins.keys()]) {
      this.endLogin(id, 'failed', 'the server restarted');
    }
    for (const sock of this.sockets.values()) void sock.end(undefined);
  }

  // The account's numbers. Logins that haven't finished linking aren't numbers.
  async list(userId: string): Promise<PhoneNumberResource[]> {
    const rows = await this.prisma.phoneNumber.findMany({
      where: { userId, NOT: { status: 'pending_qr', phoneNumber: null } },
      orderBy: { createdAt: 'desc' },
    });
    return Promise.all(rows.map((row) => toResource(row, undefined)));
  }

  // haveQr: see toResource.
  async get(
    userId: string,
    id: string,
    haveQr?: string,
  ): Promise<PhoneNumberResource> {
    const row = await this.owned(userId, this.relinked.get(id) ?? id);
    return toResource(row, this.logins.get(row.id), haveQr);
  }

  // A fresh login on a new row. Resolves once WhatsApp hands out the first QR
  // code (or the pairing code).
  async startLogin(
    userId: string,
    email: string,
    req: LoginRequest,
  ): Promise<PhoneNumberResource> {
    const running = await this.prisma.phoneNumber.findMany({
      where: { userId, status: 'pending_qr', waJid: null },
      orderBy: { createdAt: 'desc' },
    });
    if (!req.byCode) {
      const live = running.find(
        (row) =>
          this.sockets.has(row.id) &&
          this.logins.has(row.id) &&
          !(req.forceQr && this.logins.get(row.id)?.byCode),
      );
      if (live) return toResource(live, this.logins.get(live.id));
    }
    const replaced = running.filter(
      (row) => req.byCode || (req.forceQr && this.logins.get(row.id)?.byCode),
    );

    const row = await this.prisma.phoneNumber.create({
      data: { userId, label: req.label },
    });
    try {
      await this.openLogin(
        row.id,
        email,
        req.byCode ? req.phoneNumber : undefined,
      );
    } catch (err) {
      this.stopSocket(row.id);
      await this.deleteRow(row.id);
      throw this.loginError(err as Error, req.byCode, email);
    }

    // A code login replaces whatever the user had open, QR or an earlier code,
    // and a QR login asked for by name replaces a code, but only now that the
    // new one is in hand: if WhatsApp had refused it, the one still on screen
    // would keep working. The dashboard also polls the old row until the new
    // one comes back. One the phone linked in the meantime is a number now, so
    // it stays.
    for (const old of replaced) {
      if (this.logins.get(old.id)?.paired) continue;
      this.endLogin(old.id, 'cancelled', 'replaced by a new login');
      this.stopSocket(old.id);
      await this.deleteRow(old.id);
    }
    return this.get(userId, row.id);
  }

  // A new QR code for an existing row. forceRepair first unlinks the device
  // that is there now; the row, and the chat agent it's assigned to, stay.
  async restartLogin(
    userId: string,
    id: string,
    forceRepair: boolean,
    email: string,
  ): Promise<PhoneNumberResource> {
    const row = await this.owned(userId, id);
    const sock = this.sockets.get(id);
    if (!forceRepair) {
      if (row.status === 'connected' && sock) {
        throw apiError(
          HttpStatus.CONFLICT,
          'phone number is already connected',
        );
      }
      if (sock && this.logins.has(id)) {
        throw apiError(
          HttpStatus.CONFLICT,
          'phone number login is already in progress',
        );
      }
    }

    if (forceRepair) await this.unlinkOrFail(id, row.waJid);
    else this.stopSocket(id);
    await this.prisma.whatsAppAuth.deleteMany({ where: { phoneNumberId: id } });
    await this.prisma.phoneNumber.update({
      where: { id },
      data: { status: 'pending_qr', qrCode: null },
    });

    try {
      await this.openLogin(id, email);
    } catch (err) {
      this.stopSocket(id);
      this.logins.delete(id);
      await this.prisma.phoneNumber.update({
        where: { id },
        data: { status: 'disconnected', qrCode: null },
      });
      throw this.loginError(err as Error, false, email);
    }
    return this.get(userId, id);
  }

  // Unlinks the device from WhatsApp and deletes the row (and its auth keys).
  // Nothing is deleted until WhatsApp has confirmed the device is gone from
  // the phone's Linked devices: deleting the keys first would leave a device
  // there that nothing can remove any more.
  async logout(userId: string, id: string) {
    const row = await this.owned(userId, id);
    await this.unlinkOrFail(id, row.waJid);
    await this.reportNumber(id, 'number removed');
    await this.deleteRow(id);
  }

  // Sends a text on one of the user's numbers, for a person replying from the
  // dashboard. Only a linked number that is online can send.
  async sendText(userId: string, id: string, jid: string, text: string) {
    const sock = this.sockets.get(id);
    const row = await this.prisma.phoneNumber.findFirst({
      where: { id, userId },
      select: { status: true },
    });
    if (!sock || row?.status !== 'connected' || this.logins.has(id)) {
      throw new NumberNotConnectedError();
    }
    await this.sendFrom(sock, jid, text);
  }

  // The groups a linked number is in, each with whether the AI is on there, and
  // the agent that would answer.
  async listGroups(userId: string, id: string) {
    const sock = await this.liveSocket(userId, id);
    const [groups, on, agent] = await Promise.all([
      this.groupsOf(id, sock),
      this.prisma.aiGroup.findMany({
        where: { phoneNumberId: id },
        select: { groupJid: true },
      }),
      this.prisma.chatAgent.findFirst({
        where: { phoneNumberId: id },
        select: { id: true, agentName: true, status: true },
      }),
    ]);
    const enabled = new Set(on.map((group) => group.groupJid));
    return {
      chat_agent: agent && {
        id: agent.id,
        name: agent.agentName,
        status: agent.status,
      },
      groups: groups.map((group) => ({
        ...group,
        ai_enabled: enabled.has(group.jid),
      })),
    };
  }

  // Switches the AI on or off in one group; the thread's own switch in the
  // dashboard follows. Off always works, number offline or not: nothing about
  // it needs WhatsApp.
  async setGroupAi(userId: string, id: string, jid: string, on: boolean) {
    if (on) {
      const sock = await this.liveSocket(userId, id);
      const group = (await this.groupsOf(id, sock)).find((g) => g.jid === jid);
      if (!group) {
        throw apiError(
          HttpStatus.NOT_FOUND,
          'This number is not in that group.',
        );
      }
      if (!group.can_send) {
        throw apiError(
          HttpStatus.CONFLICT,
          'Only admins can post in this group, so the AI could not reply there.',
        );
      }
      await this.prisma.aiGroup.upsert({
        where: { phoneNumberId_groupJid: { phoneNumberId: id, groupJid: jid } },
        create: { phoneNumberId: id, groupJid: jid, name: group.name },
        update: { name: group.name },
      });
      this.aiGroups.get(id)?.add(jid);
    } else {
      await this.owned(userId, id);
      await this.prisma.aiGroup.deleteMany({
        where: { phoneNumberId: id, groupJid: jid },
      });
      this.aiGroups.get(id)?.delete(jid);
    }
    await this.prisma.chatConversation.updateMany({
      where: { phoneNumberId: id, peerJid: jid },
      data: { aiReplyEnabled: on },
    });
    await this.reportNumber(id, on ? 'group AI on' : 'group AI off');
    return { jid, ai_enabled: on };
  }

  // Whether a phone number (E.164) has a WhatsApp account, asked from one of
  // the user's linked numbers. Run before an order-alert number is saved, so a
  // number no one can message is refused then instead of failing on every
  // order later.
  async isOnWhatsApp(userId: string, id: string, phone: string) {
    const sock = await this.liveSocket(userId, id);
    const digits = phone.replace(/\D/g, '');
    try {
      // An empty list is WhatsApp's "no account"; no list at all is no answer.
      const found = await sock.onWhatsApp(`+${digits}`);
      if (!found) throw new Error('no answer');
      return found.some((hit) => hit.exists);
    } catch (err) {
      this.logger.warn(
        `checking +${digits} on ${id}: ${(err as Error).message}`,
      );
      throw apiError(
        HttpStatus.BAD_GATEWAY,
        "Couldn't check this number with WhatsApp right now. Try again in a moment.",
      );
    }
  }

  // Follow-ups read the phone's chat history through this. Called once at boot.
  onHistory(listener: HistoryListener) {
    this.historyListeners.push(listener);
  }

  // Asks the phone to send its chat history again to this linked device
  // (WhatsApp's FULL_HISTORY_SYNC_ON_DEMAND, which Baileys has but never sends
  // itself). The chunks come back as messaging-history.set and are passed to
  // the history listeners for the next `listenMs`. The phone must be online;
  // whether it answers at all is up to WhatsApp.
  async requestPhoneHistory(
    userId: string,
    id: string,
    days: number,
    listenMs: number,
  ) {
    const sock = await this.liveSocket(userId, id);
    clearTimeout(this.historyWanted.get(id));
    const timer = setTimeout(() => this.historyWanted.delete(id), listenMs);
    timer.unref();
    this.historyWanted.set(id, timer);
    try {
      await sock.sendPeerDataOperationMessage({
        peerDataOperationRequestType:
          proto.Message.PeerDataOperationRequestType
            .FULL_HISTORY_SYNC_ON_DEMAND,
        fullHistorySyncOnDemandRequest: {
          requestMetadata: { requestId: randomBytes(16).toString('hex') },
          historySyncConfig: {
            fullSyncDaysLimit: days,
            recentSyncDaysLimit: days,
            fullSyncSizeMbLimit: HISTORY_SIZE_LIMIT_MB,
            supportGroupHistory: false,
            onDemandReady: true,
          },
        },
      });
    } catch (err) {
      clearTimeout(timer);
      this.historyWanted.delete(id);
      this.logger.warn(
        `asking ${id}'s phone for its history failed: ${(err as Error).message}`,
      );
      throw apiError(
        HttpStatus.BAD_GATEWAY,
        "Couldn't reach this number's phone. Make sure it's online and try again.",
      );
    }
    activity(`follow-ups: asked ${id}'s phone for ${days} days of chats`);
  }

  // The socket of one of the user's numbers, if it's linked and online.
  private async liveSocket(userId: string, id: string) {
    const row = await this.owned(userId, id);
    const sock = this.sockets.get(id);
    if (!sock || row.status !== 'connected' || this.logins.has(id)) {
      throw apiError(
        HttpStatus.CONFLICT,
        'This number is offline. Reconnect it on the Phone Numbers page and try again.',
      );
    }
    return sock;
  }

  // A number's groups, from WhatsApp. A community's parent has no chat of its
  // own to answer in, so it isn't one.
  private async groupsOf(id: string, sock: WASocket) {
    const cached = this.groupLists.get(id);
    if (cached && Date.now() - cached.at < GROUP_LIST_TTL_MS) {
      return this.readGroups(id, cached.groups);
    }
    const own = ownJids(sock);
    const groups = sock.groupFetchAllParticipating().then((all) =>
      Object.values(all)
        .filter((group) => !group.isCommunity)
        .map((group) => toGroupSummary(group, own))
        .sort((a, b) => a.name.localeCompare(b.name)),
    );
    this.groupLists.set(id, { at: Date.now(), groups });
    return this.readGroups(id, groups);
  }

  private async readGroups(id: string, groups: Promise<GroupSummary[]>) {
    try {
      return await groups;
    } catch (err) {
      this.groupLists.delete(id);
      this.logger.warn(`reading ${id}'s groups: ${(err as Error).message}`);
      throw apiError(
        HttpStatus.BAD_GATEWAY,
        "Couldn't read this number's groups from WhatsApp. Try again in a moment.",
      );
    }
  }

  // Sends a text to a phone number (E.164) rather than to a chat. WhatsApp is
  // asked for the number's account first: it knows the JID a number really
  // uses, and a number that isn't on WhatsApp would otherwise swallow the
  // message without a word. If that lookup itself fails, the plain JID is used.
  private async sendToNumber(sock: WASocket, phone: string, text: string) {
    return this.sendFrom(sock, await this.numberJid(sock, phone), text);
  }

  // The WhatsApp address of a phone number (E.164), refusing one WhatsApp says
  // has no account.
  private async numberJid(sock: WASocket, phone: string) {
    const digits = phone.replace(/\D/g, '');
    const found = await sock.onWhatsApp(`+${digits}`).catch(() => undefined);
    if (found && !found.some((hit) => hit.exists)) {
      throw new Error(`+${digits} is not on WhatsApp`);
    }
    return found?.find((hit) => hit.exists)?.jid ?? `${digits}@s.whatsapp.net`;
  }

  private sendFrom(sock: WASocket, jid: string, text: string) {
    const trace = this.traces.get(sock);
    if (trace) trace.sentAt = Date.now();
    return sock.sendMessage(jid, { text });
  }

  // The number's connection now. A reconnect replaces the socket a message
  // came in on, so what answers it has to look again rather than keep that one.
  private socketNow(id: string, arrivedOn: WASocket) {
    return this.sockets.get(id) ?? arrivedOn;
  }

  // Sends on the number's current connection. If that connection closed
  // before the message left (Baileys refuses to write to a closed socket, so
  // nothing went out), it waits for the number to reconnect and sends once
  // more on the new connection.
  private async sendLive<T>(
    id: string,
    arrivedOn: WASocket,
    send: (sock: WASocket) => Promise<T>,
  ): Promise<T> {
    const sock = this.socketNow(id, arrivedOn);
    try {
      return await send(sock);
    } catch (err) {
      if (!connectionClosed(err)) throw err;
      const next = await this.reopened(id, sock);
      if (!next) throw err;
      this.logger.warn(
        `${id} reconnected while a reply was on its way; resent`,
      );
      return send(next);
    }
  }

  // The number's new connection once it's open, or undefined if it isn't back
  // within RESEND_WAIT_MS.
  private async reopened(id: string, closed: WASocket) {
    const until = Date.now() + RESEND_WAIT_MS;
    while (Date.now() < until && !this.shuttingDown) {
      const sock = this.sockets.get(id);
      if (
        sock &&
        sock !== closed &&
        this.traces.get(sock)?.openedAt &&
        sock.ws.isOpen
      ) {
        return sock;
      }
      await sleep(RESEND_POLL_MS);
    }
    return undefined;
  }

  // The first send of a file uploads it. For a while after that, whoever asks
  // next gets a message pointing at that upload, so the file is neither read from
  // its database nor uploaded again. Each person's message is still encrypted for
  // them; only the file, which has its own key, is shared, as a forward does.
  //
  // albumParentKey puts a photo into that album (sendAlbum). The kept copy never
  // carries it, so a later single send isn't tied to an old album.
  private async sendFileFrom(
    id: string,
    sock: WASocket,
    jid: string,
    file: OutgoingFile,
    albumParentKey?: WAMessageKey,
  ) {
    const trace = this.traces.get(sock);
    if (trace) trace.sentAt = Date.now();

    const key = `${id}|${file.id}`;
    const upload = this.uploads.get(key);
    if (upload && Date.now() - upload.at < UPLOAD_REUSE_MS) {
      const content = proto.Message.decode(upload.message);
      // Every message has a secret of its own, which Baileys makes for a new one.
      if (content.messageContextInfo?.messageSecret) {
        content.messageContextInfo.messageSecret = randomBytes(32);
      }
      if (albumParentKey) {
        content.messageContextInfo = {
          ...content.messageContextInfo,
          messageAssociation: {
            associationType:
              proto.MessageAssociation.AssociationType.MEDIA_ALBUM,
            parentMessageKey: albumParentKey,
          },
        };
      }
      const message = generateWAMessageFromContent(jid, content, {
        userJid: sock.user!.id,
        messageId: generateMessageIDV2(sock.user?.id),
      });
      try {
        await sock.relayMessage(jid, message.message!, {
          messageId: message.key.id!,
        });
      } catch (err) {
        // The next try uploads it afresh, whatever went wrong here.
        this.uploads.delete(key);
        throw err;
      }
      return message;
    }

    const data = await file.load();
    const sent = await sock.sendMessage(
      jid,
      sendsAsPhoto(file.mimeType)
        ? {
            image: data,
            mimetype: file.mimeType,
            ...(albumParentKey ? { albumParentKey } : {}),
          }
        : {
            document: data,
            mimetype: file.mimeType,
            fileName: file.fileName,
          },
    );
    if (sent?.message) {
      let kept = proto.Message.encode(sent.message).finish();
      if (sent.message.messageContextInfo?.messageAssociation) {
        const copy = proto.Message.decode(kept);
        delete copy.messageContextInfo!.messageAssociation;
        kept = proto.Message.encode(copy).finish();
      }
      this.uploads.set(key, { at: Date.now(), message: kept });
    }
    return sent;
  }

  // A set of images (Images & Files > Multiple) as one WhatsApp album, the grid
  // with "+N" on its last tile: an album message saying how many photos follow,
  // then each photo pointing at it. Only JPEG and PNG go as photos; a WebP of
  // the set follows as a document. Each step is its own sendLive, so a
  // reconnect midway resends that step only and the album isn't sent twice. An
  // album that won't start still sends the photos, one by one; one photo that
  // won't go doesn't hold back the rest, and the set only fails when none went.
  private async sendAlbum(
    id: string,
    arrivedOn: WASocket,
    jid: string,
    files: OutgoingFile[],
  ) {
    const photos = files.filter((file) => sendsAsPhoto(file.mimeType));
    const others = files.filter((file) => !sendsAsPhoto(file.mimeType));
    // A set can hold 50; it goes as albums of at most ALBUM_MAX_PHOTOS, split
    // evenly (50 as 25 + 25, 31 as 16 + 15) so no photo is left on its own.
    const albums: OutgoingFile[][] = [];
    const size = Math.ceil(
      photos.length / Math.max(1, Math.ceil(photos.length / ALBUM_MAX_PHOTOS)),
    );
    for (let i = 0; i < photos.length; i += size) {
      albums.push(photos.slice(i, i + size));
    }
    let sent = 0;
    let lastError: unknown;
    const sendOne = async (file: OutgoingFile, parentKey?: WAMessageKey) => {
      try {
        await this.sendLive(id, arrivedOn, (s) =>
          this.sendFileFrom(id, s, jid, file, parentKey),
        );
        sent++;
      } catch (err) {
        lastError = err;
        this.logger.warn(
          `${id} could not send image ${file.id} of a set: ${(err as Error).message}`,
        );
      }
    };
    for (const album of albums) {
      let parentKey: WAMessageKey | undefined;
      if (album.length >= 2) {
        try {
          const parent = await this.sendLive(id, arrivedOn, (s) =>
            s.sendMessage(jid, {
              album: { expectedImageCount: album.length },
            }),
          );
          parentKey = parent?.key;
        } catch (err) {
          this.logger.warn(
            `${id} album could not start, sending the photos one by one: ${(err as Error).message}`,
          );
        }
      }
      for (const file of album) await sendOne(file, parentKey);
    }
    for (const file of others) await sendOne(file);
    if (!sent) throw lastError;
  }

  // unlink for a request: a WhatsApp that can't be reached is a 502, and the
  // number goes back online so it keeps working until the next try.
  private async unlinkOrFail(id: string, waJid: string | null) {
    try {
      await this.unlink(id, waJid);
    } catch (err) {
      this.logger.warn(`unlink ${id} failed: ${(err as Error).message}`);
      if (!this.sockets.has(id)) {
        this.connect(id).catch((e: Error) =>
          this.logger.error(`reconnect ${id} failed: ${e.message}`),
        );
      }
      throw apiError(
        HttpStatus.BAD_GATEWAY,
        "Couldn't reach WhatsApp to unlink this number from Linked devices. Nothing was removed; try again in a moment.",
      );
    }
  }

  // Removes this server's device from the phone's WhatsApp > Linked devices
  // and waits for WhatsApp to confirm it (Baileys' own logout() sends the
  // request without waiting, and silently does nothing on a closed socket).
  // Uses the open socket when there is one, else a short-lived one opened
  // with the stored keys. A number that never linked, or a login whose keys
  // were already reset, has nothing to unlink.
  private async unlink(id: string, waJid: string | null) {
    const sock = this.sockets.get(id);
    this.sockets.delete(id);
    const login = this.logins.get(id);
    this.endLogin(id, 'cancelled');
    if (!waJid || login) {
      void sock?.end(undefined);
      return;
    }

    if (sock?.user) {
      try {
        await removeDevice(sock, waJid);
        this.logger.log(`${id} unlinked from WhatsApp`);
        return;
      } catch (err) {
        this.logger.warn(
          `unlink ${id} on the open socket failed: ${(err as Error).message}`,
        );
      } finally {
        void sock.end(undefined);
      }
    } else {
      void sock?.end(undefined);
    }
    await this.unlinkWithFreshSocket(id, waJid);
  }

  private async unlinkWithFreshSocket(id: string, waJid: string) {
    const [{ state }, version] = await Promise.all([
      usePrismaAuthState(this.prisma, id),
      this.waVersion(),
    ]);
    if (!state.creds.me) return;
    const sock = this.makeSocket(id, state, version);

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void sock.end(undefined);
        if (err) reject(err);
        else resolve();
      };
      const timer = setTimeout(
        () => finish(new Error('WhatsApp did not answer in time')),
        UNLINK_TIMEOUT_MS,
      );
      sock.ev.on('connection.update', ({ connection, lastDisconnect }) => {
        if (connection === 'open') {
          removeDevice(sock, waJid).then(() => {
            this.logger.log(`${id} unlinked from WhatsApp`);
            finish();
          }, finish);
        }
        if (connection !== 'close') return;
        const code = closeCode(lastDisconnect?.error);
        if (code === DisconnectReason.loggedOut) {
          // Already removed on the phone.
          finish();
        } else if (code !== undefined && KEYS_REFUSED.has(code)) {
          // WhatsApp won't take these keys any more, so this server can't
          // unlink with them; retrying wouldn't change that.
          this.logger.warn(
            `${id}: WhatsApp refused its keys (${code}); if the phone still lists the device, remove it there`,
          );
          finish();
        } else {
          finish(new Error(`connection closed (${code ?? 'no code'})`));
        }
      });
    });
  }

  private async owned(userId: string, id: string) {
    const row = await this.prisma.phoneNumber.findFirst({
      where: { id, userId },
    });
    if (!row) throw apiError(HttpStatus.NOT_FOUND, 'phone number not found');
    return row;
  }

  // Opens a socket for a login and waits for its first QR or pairing code.
  private async openLogin(id: string, email: string, phoneNumber?: string) {
    const login: LoginState = {
      email,
      byCode: !!phoneNumber,
      phoneNumber,
      startedAt: Date.now(),
      qrCount: 0,
    };
    this.logins.set(id, login);
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error('WhatsApp did not return a login code in time')),
        FIRST_CODE_TIMEOUT_MS,
      );
      const settle = (err?: Error) => {
        clearTimeout(timer);
        if (err) reject(err);
        else resolve();
      };
      this.connect(id, {
        pairWith: phoneNumber?.slice(1),
        onCode: () => settle(),
        onError: settle,
      }).catch(settle);
    });
    login.codeShown = true;
    reportLogin(login, 'started');
  }

  // Forgets a login and reports how it ended. One that never got as far as
  // showing a code is reported by loginError instead.
  private endLogin(id: string, outcome: string, detail?: string) {
    const login = this.logins.get(id);
    this.logins.delete(id);
    if (login?.codeShown) reportLogin(login, outcome, detail);
  }

  private loginError(err: Error, byCode: boolean, email: string) {
    this.logger.warn(`login failed: ${err.message}`);
    reportLogin({ email, byCode }, 'failed', err.message);
    if (
      err instanceof PairingRefusedError &&
      err.code === PAIRING_RATE_LIMITED
    ) {
      return apiError(
        HttpStatus.TOO_MANY_REQUESTS,
        'WhatsApp has paused new codes for this number after too many tries. Wait a while, then get a new code, or scan the QR code instead.',
      );
    }
    if (byCode) {
      return apiError(
        HttpStatus.BAD_REQUEST,
        'WhatsApp could not create a code for this number. Check it includes the country code and is the number WhatsApp is on.',
      );
    }
    return apiError(
      HttpStatus.INTERNAL_SERVER_ERROR,
      'failed to start phone number login',
    );
  }

  // The current WhatsApp Web version (a stale one gets the socket refused),
  // read from WhatsApp itself: fetchLatestBaileysVersion only returns the
  // constant in Baileys' repo, which goes months between updates. Fetched at
  // most once an hour rather than on every connect: WhatsApp's forced reconnect
  // right after a scan used to wait on it again.
  private async waVersion() {
    if (this.version && Date.now() - this.version.at < VERSION_TTL_MS) {
      return this.version.value;
    }
    const { version, isLatest } = await fetchLatestWaWebVersion({
      signal: AbortSignal.timeout(VERSION_FETCH_TIMEOUT_MS),
    });
    // A failed fetch returns the version Baileys shipped with: good for this
    // connect, but not worth keeping for an hour.
    if (isLatest) this.version = { value: version, at: Date.now() };
    return this.version?.value ?? version;
  }

  private stopSocket(id: string) {
    const sock = this.sockets.get(id);
    this.sockets.delete(id);
    void sock?.end(undefined);
  }

  // One activity line about a linked number. A draft has no number to report,
  // and a failed lookup mustn't stop whatever comes next.
  private async reportNumber(id: string, what: string, detail?: string) {
    const row = await this.prisma.phoneNumber
      .findUnique({
        where: { id },
        select: { phoneNumber: true, user: { select: { email: true } } },
      })
      .catch(() => null);
    if (row?.phoneNumber) {
      const suffix = detail ? ` - ${detail}` : '';
      activity(`${what}: ${row.user.email} - ${row.phoneNumber}${suffix}`);
    }
  }

  // Deletes a phone number. Its chat agent is paused first: an active agent
  // must have a number, so the foreign key's SET NULL alone would fail.
  private async deleteRow(id: string) {
    this.logins.delete(id);
    this.failures.delete(id);
    this.aiGroups.delete(id);
    this.groupLists.delete(id);
    await this.prisma.$transaction(
      [
        this.prisma.chatAgent.updateMany({
          where: { phoneNumberId: id },
          data: { phoneNumberId: null, status: 'inactive' },
        }),
        this.prisma.phoneNumber.deleteMany({ where: { id } }),
      ],
      TX_OPTIONS,
    );
  }

  // An open socket has no row behind it any more: its account was deleted, or
  // the row was removed from outside this service. Nothing else would ever
  // close it, and it would hold one of the phone's linked-device slots with no
  // way to remove it from the dashboard. Queued work on a socket already closed
  // ends up here too, and finds nothing to do.
  private rowGone(id: string) {
    if (!this.sockets.has(id)) return;
    void (async () => {
      // Unlinking can't be undone, so the row is looked up once more first.
      const row = await this.prisma.phoneNumber.findUnique({
        where: { id },
        select: { id: true },
      });
      const sock = this.sockets.get(id);
      if (row || !sock) return;

      // A login the phone never finished has no device to remove.
      const login = this.logins.get(id);
      const waJid = login && !login.paired ? null : (sock.user?.id ?? null);
      this.endLogin(id, 'cancelled');
      this.failures.delete(id);
      this.aiGroups.delete(id);
      this.groupLists.delete(id);
      this.logger.warn(`${id}: row deleted, closing its socket`);
      await this.unlink(id, waJid);
    })().catch((err: Error) =>
      this.logger.warn(`closing ${id} failed: ${err.message}`),
    );
  }

  private makeSocket(
    id: string,
    state: AuthenticationState,
    version: WAVersion,
    pairWith?: string,
  ) {
    // The number is known once linked, or from the start of a pairing-code
    // login; a QR login only learns it when the phone scans.
    const me = state.creds.me?.id;
    const proxy = proxyForNumber(id, (me && jidDecode(me)?.user) || pairWith);
    if (proxy) this.logger.log(`${id} connects through ${proxy.label}`);
    const keyCache = new KeyCache();
    const { result: sock, shared } = withSharedAsyncStorage(() =>
      makeWASocket({
        version,
        ...(proxy && { agent: proxy.agent, fetchAgent: proxy.fetchAgent }),
        auth: {
          creds: state.creds,
          keys: makeCacheableSignalKeyStore(
            state.keys,
            this.baileysLogger,
            keyCache,
          ),
        },
        logger: this.baileysLogger,
        browser: BROWSER,
        markOnlineOnConnect: false,
        // Old messages aren't answered, so there's no point downloading them.
        syncFullHistory: false,
        // Baileys' default (all but FULL), plus FULL while the owner is
        // importing chats for follow-ups (requestPhoneHistory).
        shouldSyncHistoryMessage: ({ syncType }) =>
          syncType !== proto.Message.HistorySyncType.FULL ||
          this.historyWanted.has(id),
        // Status updates, channels and groups the AI is off in never get a reply,
        // so Baileys acks them without decrypting or storing their sender keys.
        // On a busy number that is most of the traffic, and most of the CPU. A
        // group switched on later has no sender keys yet: the first message from
        // each person can't be read, so Baileys asks for it again.
        shouldIgnoreJid: (jid) =>
          isJidGroup(jid)
            ? !this.aiGroups.get(id)?.has(jid)
            : isJidBroadcast(jid) || isJidNewsletter(jid),
        // What this socket sends isn't reported back as a new message, so a
        // message "from me" can only be one a person sent from the phone (or
        // another linked device), which is saved on that customer's thread.
        emitOwnEvents: false,
      }),
    );
    this.keyCaches.set(sock, keyCache);
    this.socketsMade += 1;
    // Said once, so a Baileys update that brings the leak back shows in the log.
    if (!shared && this.socketsMade === 1) {
      activity(
        'memory: the sockets do not share their async storage, check shared-async-storage.ts against this Baileys',
      );
    }
    // Swapped in before the socket connects, so the history sync fills the
    // capped cache, not Baileys' uncapped one.
    (
      sock.signalRepository.lidMapping as unknown as {
        mappingCache: RecentCache<string>;
      }
    ).mappingCache = new RecentCache(LID_CACHE_SIZE);
    if (proxy) this.proxies.set(sock, proxy);
    // Status posts get a plain ack, not Baileys' error-500 nack (see the file).
    ackStatusPostsPlainly(sock, (err) =>
      this.logger.debug?.(`${id} status ack failed: ${err.message}`),
    );
    // Baileys drops a contact's reply token when the account's server flag is
    // off, but WhatsApp Web no longer reads that flag and always sends a valid
    // one. Without it a reply reportedly counts as reaching out to a stranger,
    // the thing WhatsApp restricts linked devices for.
    Object.defineProperty(sock.serverProps, 'privacyTokenOn1to1', {
      get: () => true,
      set: () => undefined,
    });
    return sock;
  }

  private async connect(id: string, opts: ConnectOptions = {}) {
    const [{ state, saveCreds }, version, groups] = await Promise.all([
      usePrismaAuthState(this.prisma, id, () => this.rowGone(id)),
      this.waVersion(),
      // A failed read leaves the groups off, and mustn't keep the number down.
      this.prisma.aiGroup
        .findMany({ where: { phoneNumberId: id }, select: { groupJid: true } })
        .catch((err: Error) => {
          this.logger.error(`reading ${id}'s AI groups: ${err.message}`);
          return [];
        }),
    ]);
    // Another connect for this number got here first while this one waited on
    // the database (a reconnect timer and the second resume pass, say). A
    // second socket would push the first out of `sockets` still running: it
    // would keep its memory and its timers, never be ended, and fight the new
    // one for the same device.
    if (this.sockets.has(id)) return;
    this.aiGroups.set(id, new Set(groups.map((group) => group.groupJid)));
    const sock = this.makeSocket(id, state, version, opts.pairWith);
    this.sockets.set(id, sock);
    const trace: DeviceTrace = {};
    this.traces.set(sock, trace);
    let pairingRequested = false;
    let saving = Promise.resolve();

    // One at a time, or an older save can land last: pairing updates the creds
    // several times within moments, and the last one is what makes it a device.
    sock.ev.on('creds.update', () => {
      saving = saving
        .then(saveCreds)
        .catch((err: Error) =>
          this.logger.error(`save creds ${id} failed: ${err.message}`),
        );
    });

    sock.ev.on('connection.update', (update) => {
      const { connection, lastDisconnect, qr, isNewLogin, reachoutTimeLock } =
        update;
      void (async () => {
        // WhatsApp can remove a device within a second of announcing this, so
        // it's noted before anything that waits.
        if (reachoutTimeLock) {
          trace.restriction = reachoutTimeLock.isActive
            ? describeRestriction(reachoutTimeLock)
            : undefined;
          if (trace.restriction) {
            await this.reportNumber(
              id,
              'WhatsApp restricted a number',
              trace.restriction,
            );
          }
        }

        // The phone has linked this device. The row says so straight away:
        // the socket only opens after a reconnect, and a restart in that gap
        // must find a number to resume, not a draft to delete.
        if (isNewLogin && state.creds.me) {
          const login = this.logins.get(id);
          if (login) login.paired = true;
          await this.prisma.phoneNumber.updateMany({
            where: { id },
            data: { waJid: state.creds.me.id },
          });
        }

        if (qr && opts.pairWith && !state.creds.registered) {
          if (pairingRequested) return;
          pairingRequested = true;
          try {
            const [, pairingCode] = await Promise.all([
              pairingAccepted(sock),
              requestPairingCode(sock, state, opts.pairWith),
            ]);
            const login = this.logins.get(id);
            if (login) login.pairingCode = pairingCode;
            opts.onCode?.();
          } catch (err) {
            opts.onError?.(err as Error);
          }
        } else if (qr) {
          const login = this.logins.get(id);
          if (login) {
            login.qrAt = Date.now();
            login.qrCount += 1;
          }
          await this.prisma.phoneNumber.updateMany({
            where: { id },
            data: { status: 'pending_qr', qrCode: qr },
          });
          opts.onCode?.();
        }

        if (connection === 'open') {
          trace.openedAt = Date.now();
          opts.onSettled?.();
          await this.markConnected(id, sock);
          // The answer comes back through connection.update. An account
          // restricted before this server sent anything wasn't restricted for
          // its replies.
          sock
            .fetchAccountReachoutTimelock()
            .catch((err: Error) =>
              this.logger.warn(`restriction check ${id}: ${err.message}`),
            );
        }

        if (connection === 'close') {
          opts.onSettled?.();
          // The reconnect after pairing reads back what was just being saved.
          await saving;
          await this.handleClose(
            id,
            sock,
            lastDisconnect?.error,
            !!state.creds.me,
          );
        }
      })().catch((err: Error) => {
        this.logger.error(`connection.update ${id} failed: ${err.message}`);
        this.endLogin(id, 'failed', err.message);
      });
    });

    // Both upsert types are real incoming messages: 'notify' arrived while
    // connected, 'append' was queued by WhatsApp while this socket was down
    // (every restart, reconnect, and the forced reconnect after a scan) and
    // is delivered on connect. Dropping 'append' left those unanswered.
    // History sync comes as messaging-history.set, not here.
    sock.ev.on('messages.upsert', ({ messages }) => {
      for (const message of messages) this.answer(id, sock, message);
    });

    // History is only read while the owner is importing chats for follow-ups;
    // the copy WhatsApp sends at link time is otherwise left alone as before.
    sock.ev.on('messaging-history.set', (data) => {
      if (!this.historyWanted.has(id)) return;
      for (const listener of this.historyListeners) {
        listener(id, sock, data).catch((err: Error) =>
          this.logger.error(`reading ${id}'s chat history: ${err.message}`),
        );
      }
    });
  }

  // Hands a just-received private message (text, voice message or photo) to
  // the chat agent on this number, which decides whether it reads the media.
  // Status updates and channels are skipped, and so is a group unless the AI
  // is on there and the message is for this number. A message from the account
  // itself was typed by a person on the phone: see personSent.
  private answer(id: string, sock: WASocket, message: WAMessage) {
    const jid = message.key.remoteJid;
    if (!jid) return;
    if (isJidBroadcast(jid) || isJidNewsletter(jid)) return;
    if (isJidGroup(jid)) {
      this.answerInGroup(id, sock, message, jid);
      return;
    }
    const sentAt = Number(message.messageTimestamp ?? 0);
    if (sentAt && Date.now() / 1000 - sentAt > STALE_MESSAGE_SECONDS) return;
    if (message.key.fromMe) {
      this.personSent(id, sock, message).catch((err: Error) =>
        this.logger.error(
          `saving a message sent from the phone on ${id} failed: ${err.message}`,
        ),
      );
      return;
    }
    const content = normalizeMessageContent(message.message);
    const text = messageText(content)?.trim() ?? '';
    const media = this.incomingMedia(sock, message, content);
    if (!text && !media) return;
    // An "@lid" chat often carries the sender's number as the alternate JID.
    const pnJid = [jid, message.key.remoteJidAlt].find((j) => isPnUser(j));
    const pnUser = pnJid ? jidDecode(pnJid)?.user : undefined;

    this.responder
      .respond({
        phoneNumberId: id,
        peerJid: jid,
        peerPhone: pnUser ? `+${pnUser}` : undefined,
        peerName: message.pushName ?? undefined,
        messageId: message.key.id ?? undefined,
        text,
        media,
        send: (reply) =>
          this.sendLive(id, sock, (s) => this.sendFrom(s, jid, reply)),
        sendTo: (phone, text) =>
          this.sendLive(id, sock, (s) => this.sendToNumber(s, phone, text)),
        sendPhotosTo: async (phone, files) => {
          const to = await this.sendLive(id, sock, (s) =>
            this.numberJid(s, phone),
          );
          return this.sendAlbum(id, sock, to, files);
        },
        sendFile: (file) =>
          this.sendLive(id, sock, (s) => this.sendFileFrom(id, s, jid, file)),
        sendAlbum: (files) => this.sendAlbum(id, sock, jid, files),
        setTyping: (typing) =>
          this.socketNow(id, sock).sendPresenceUpdate(
            typing ? 'composing' : 'paused',
            jid,
          ),
      })
      .catch((err: Error) =>
        this.logger.error(`answering on ${id} failed: ${err.message}`),
      );
  }

  // A message in a group. Only one that tags this number or replies to it gets
  // through, so the AI doesn't join in on everything said there, and the rest
  // isn't saved. The reply doesn't quote anyone: a quote of another AI number's
  // message would read to that number as a reply to it, and the two would
  // answer each other for good. What the owner writes there from the phone is
  // theirs, and isn't saved either.
  private answerInGroup(
    id: string,
    sock: WASocket,
    message: WAMessage,
    jid: string,
  ) {
    if (!this.aiGroups.get(id)?.has(jid) || message.key.fromMe) return;
    const sentAt = Number(message.messageTimestamp ?? 0);
    if (sentAt && Date.now() / 1000 - sentAt > STALE_MESSAGE_SECONDS) return;

    const content = normalizeMessageContent(message.message);
    const info = contextInfoOf(content);
    const own = ownJids(sock);
    if (!isAddressed(info, own)) return;

    const media = this.incomingMedia(sock, message, content);
    const words = withoutTag(messageText(content)?.trim() ?? '', own);
    // Tagging the number under someone's question is asking it to answer that.
    const quoted = quotesSomeoneElse(info, own)
      ? messageText(normalizeMessageContent(info?.quotedMessage))?.trim()
      : undefined;
    const text = quoted
      ? `${words}\n(Replying to: "${quoted.slice(0, MAX_QUOTE_CHARS)}")`.trim()
      : words;
    if (!text && !media) return;

    this.responder
      .respond({
        phoneNumberId: id,
        peerJid: jid,
        sender: message.pushName?.trim() || UNNAMED_SENDER,
        messageId: message.key.id ?? undefined,
        text,
        media,
        send: (reply) =>
          this.sendLive(id, sock, (s) => this.sendFrom(s, jid, reply)),
        sendFile: (file) =>
          this.sendLive(id, sock, (s) => this.sendFileFrom(id, s, jid, file)),
        sendAlbum: (files) => this.sendAlbum(id, sock, jid, files),
        setTyping: (typing) =>
          this.socketNow(id, sock).sendPresenceUpdate(
            typing ? 'composing' : 'paused',
            jid,
          ),
      })
      .catch((err: Error) =>
        this.logger.error(
          `answering in a group on ${id} failed: ${err.message}`,
        ),
      );
  }

  // A person wrote to a customer from the number's own WhatsApp: the message
  // is saved on the customer's thread while the number's agent is active, and
  // not at all otherwise. The AI keeps answering; only the dashboard switch
  // turns it off. Notes to self, reactions, edits and deletions don't count.
  private async personSent(id: string, sock: WASocket, message: WAMessage) {
    const content = normalizeMessageContent(message.message);
    const text = messageText(content)?.trim() || mediaLabel(content);
    if (!text) return;

    const own = ownJids(sock);
    const jids = [message.key.remoteJid, message.key.remoteJidAlt]
      .filter((j): j is string => !!j)
      .map(jidNormalizedUser);
    if (jids.some((j) => own.includes(j))) return;
    // The customer's thread may be keyed on their "@lid" or on their number,
    // whichever their first message came from, so both are looked for.
    const mapping = sock.signalRepository.lidMapping;
    for (const jid of [...jids]) {
      const other = await (
        isLidUser(jid) ? mapping.getPNForLID(jid) : mapping.getLIDForPN(jid)
      ).catch(() => null);
      if (other) jids.push(jidNormalizedUser(other));
    }
    const peerJids = [...new Set(jids)];
    const pnUser = jidDecode(peerJids.find((j) => isPnUser(j)))?.user;

    await this.responder.personSent({
      phoneNumberId: id,
      peerJids,
      // Replies mostly arrive from the "@lid", so a new thread is opened on it.
      peerJid: peerJids.find((j) => isLidUser(j)) ?? peerJids[0],
      peerPhone: pnUser ? `+${pnUser}` : undefined,
      messageId: message.key.id ?? undefined,
      text,
    });
  }

  // A voice message (recorded or a forwarded audio file) or a photo, to be
  // downloaded only if the agent reads it. An expired file is asked for again.
  private incomingMedia(
    sock: WASocket,
    message: WAMessage,
    content: proto.IMessage | undefined,
  ): IncomingMedia | undefined {
    const audio = content?.audioMessage;
    const media = audio ?? content?.imageMessage;
    if (!media) return undefined;
    const dispatcher = this.proxies.get(sock)?.dispatcher;
    return {
      kind: audio ? 'voice' : 'image',
      mimetype: media.mimetype ?? '',
      bytes: toNumber(media.fileLength),
      seconds: audio?.seconds ?? 0,
      download: () =>
        downloadMediaMessage(
          message,
          'buffer',
          dispatcher ? { options: { dispatcher } as RequestInit } : {},
          {
            logger: this.baileysLogger,
            reuploadRequest: sock.updateMediaMessage,
          },
        ),
    };
  }

  private async markConnected(id: string, sock: WASocket) {
    const login = this.logins.get(id);
    this.logins.delete(id);
    this.failures.delete(id);
    const waJid = sock.user?.id ?? null;
    const user = waJid ? jidDecode(waJid)?.user : undefined;
    const phoneNumber = user ? `+${user}` : null;
    const row = await this.prisma.phoneNumber.findUnique({ where: { id } });
    if (!row) {
      // Removed while this socket was linking, so its keys can't be stored.
      // Leaving it would strand a device on the phone that nothing can remove.
      await this.unlink(id, waJid).catch((err: Error) =>
        this.logger.warn(`unlink ${id} failed: ${err.message}`),
      );
      return;
    }

    const existing = phoneNumber
      ? await this.prisma.phoneNumber.findFirst({
          where: { userId: row.userId, phoneNumber, id: { not: id } },
        })
      : null;
    if (existing) {
      await this.moveOnto(id, sock, existing.id, existing.waJid);
      if (login) reportLogin(login, 'completed', `linked ${phoneNumber}`);
      return;
    }

    // A freshly linked number gets its agent before the row says connected,
    // so the dashboard, which waits for 'connected', finds the agent already
    // there and opens it with no naming step. Reconnects (after a restart or
    // a deploy) skip this: the row already has its number, and an agent the
    // owner deleted stays deleted. A failure here never stops the link.
    if (!row.phoneNumber) {
      await ensureAgentForNumber(this.prisma, row.userId, id)
        .then((r) =>
          this.logger.log(
            `${id} agent on link: ${r.kind}${'agentId' in r ? ` ${r.agentId}` : ''}`,
          ),
        )
        .catch((err: Error) =>
          this.logger.warn(`auto agent for ${id} failed: ${err.message}`),
        );
    }

    await this.prisma.phoneNumber.update({
      where: { id },
      data: {
        status: 'connected',
        qrCode: null,
        waJid,
        phoneNumber,
        lastConnectedAt: new Date(),
      },
    });
    // A number linked again after it was removed takes back its old threads,
    // so a contact stays one conversation.
    if (!row.phoneNumber && phoneNumber) {
      await this.prisma
        .$executeRaw`SELECT adopt_chat_conversations(${id})`.catch(
        (err: Error) =>
          this.logger.warn(`adopting threads for ${id} failed: ${err.message}`),
      );
    }
    this.logger.log(`${id} connected as ${phoneNumber}`);
    if (login) reportLogin(login, 'completed', `linked ${phoneNumber}`);
  }

  // The account linked a number it already has: the new device's keys move
  // onto that number's row, so its id and chat agent stay as they were, and
  // the login's own row goes away.
  private async moveOnto(
    id: string,
    sock: WASocket,
    targetId: string,
    oldWaJid: string | null,
  ) {
    // The old device is replaced; unlink it so it doesn't keep holding one of
    // the phone's linked-device slots. The new scan has already succeeded, so
    // a failure here is only logged.
    await this.unlink(targetId, oldWaJid).catch((err: Error) =>
      this.logger.warn(
        `unlinking the replaced device of ${targetId} failed: ${err.message}`,
      ),
    );

    this.sockets.delete(id);
    await sock.end(undefined);
    await this.prisma.$transaction(
      [
        this.prisma.whatsAppAuth.deleteMany({
          where: { phoneNumberId: targetId },
        }),
        this.prisma.whatsAppAuth.updateMany({
          where: { phoneNumberId: id },
          data: { phoneNumberId: targetId },
        }),
        this.prisma.phoneNumber.deleteMany({ where: { id } }),
        this.prisma.phoneNumber.update({
          where: { id: targetId },
          data: { status: 'pending_qr', qrCode: null },
        }),
      ],
      TX_OPTIONS,
    );
    this.relinked.set(id, targetId);
    this.logger.log(`${id} relinked onto existing number ${targetId}`);
    // Reconnecting with the moved keys marks the row connected.
    await this.connect(targetId);
  }

  private async handleClose(
    id: string,
    sock: WASocket,
    error: Error | undefined,
    hasCreds: boolean,
  ) {
    // A socket that was replaced or ended on purpose has nothing to report.
    if (this.sockets.get(id) !== sock) return;
    this.sockets.delete(id);
    if (this.shuttingDown) return;
    const statusCode = closeCode(error);

    // Another connection took this device over. Only this server holds the
    // device's keys, so that is a newer copy of this server: a deploy starts
    // the new one before stopping the old, and it has already marked the
    // number connected. Writing 'disconnected' here would hide a working
    // number, and reconnecting would make the two kick each other off.
    if (statusCode === DisconnectReason.connectionReplaced) {
      this.endLogin(id, 'completed', 'handed to the new server');
      return;
    }

    // Logged out, from the phone or by WhatsApp itself; the socket can't tell
    // which. Either way the keys are useless now.
    if (statusCode === DisconnectReason.loggedOut) {
      this.endLogin(id, 'failed', 'WhatsApp refused the link');
      await this.reportNumber(
        id,
        'number logged out',
        describeLogout(error, this.traces.get(sock)),
      );
      await this.deleteRow(id);
      this.logger.log(`${id} logged out`);
      return;
    }

    // WhatsApp always closes the socket right after a successful scan or
    // pairing code and expects a fresh connection.
    if (statusCode === DisconnectReason.restartRequired) {
      await this.connect(id);
      return;
    }

    const row = await this.prisma.phoneNumber.findUnique({ where: { id } });
    if (!row) return;

    // A login nobody finished. One that never linked anything is dropped,
    // which is what tells the dashboard to ask for a fresh code. One the phone
    // has paired is finished, however this connection ended.
    const login = this.logins.get(id);
    if (!login?.paired && (login || !row.waJid || !hasCreds)) {
      if (statusCode === DisconnectReason.timedOut) {
        this.endLogin(id, 'expired', 'never completed on the phone');
      } else {
        this.endLogin(
          id,
          'failed',
          `connection closed (${statusCode ?? 'no code'})`,
        );
      }
      if (!row.waJid) {
        await this.deleteRow(id);
        return;
      }
      await this.prisma.phoneNumber.update({
        where: { id },
        data: { status: 'disconnected', qrCode: null },
      });
      return;
    }

    const failures = (this.failures.get(id) ?? 0) + 1;
    this.failures.set(id, failures);

    // The dashboard stops waiting at 'disconnected', so a number still on its
    // way in after pairing stays pending through its first retries.
    if (!login || failures >= PAIRED_RETRIES) {
      this.endLogin(
        id,
        'failed',
        `paired, then connection closed (${statusCode ?? 'no code'})`,
      );
      await this.prisma.phoneNumber.update({
        where: { id },
        data: { status: 'disconnected' },
      });
    }

    // A linked number dropped: keep retrying, backing off while it keeps
    // failing, and spread out (±50%) so numbers that dropped together (a
    // network blip) don't all reconnect in the same instant.
    const delay =
      Math.min(
        RECONNECT_DELAY_MS * 2 ** (failures - 1),
        MAX_RECONNECT_DELAY_MS,
      ) *
      (0.5 + Math.random());
    setTimeout(() => {
      if (this.shuttingDown || this.sockets.has(id)) return;
      this.connect(id).catch((err: Error) =>
        this.logger.error(`reconnect ${id} failed: ${err.message}`),
      );
    }, delay);
  }
}

function reportLogin(
  login: Pick<LoginState, 'email' | 'byCode'>,
  outcome: string,
  detail?: string,
) {
  const kind = login.byCode ? 'pairing code' : 'QR scan';
  const suffix = detail ? ` - ${detail}` : '';
  activity(`${kind} ${outcome}: ${login.email}${suffix}`);
}

// How this server names itself to WhatsApp: the linked device's label, and the
// pairing request's companion_platform_id/display.
const BROWSER = Browsers.macOS('Chrome');

// Baileys' requestPairingCode (rc14), with one byte fixed. Baileys sends the
// link_code_pairing_nonce as the text '0' (byte 0x30); WhatsApp Web and
// whatsmeow send a single 0x00 byte (Baileys PR #2872). With the wrong byte the
// phone doesn't show its "Enter code to link new device" notification, which
// should_show_push_notification asks for. Returns once the request is sent;
// pairingAccepted() carries WhatsApp's answer.
async function requestPairingCode(
  sock: WASocket,
  state: AuthenticationState,
  phoneNumber: string,
) {
  const { creds } = state;
  const pairingCode = bytesToCrockford(randomBytes(5));
  creds.pairingCode = pairingCode;
  creds.me = { id: jidEncode(phoneNumber, 's.whatsapp.net'), name: '~' };
  sock.ev.emit('creds.update', creds);

  const salt = randomBytes(32);
  const iv = randomBytes(16);
  const key = await derivePairingCodeKey(pairingCode, salt);
  const wrappedEphemeralPub = Buffer.concat([
    salt,
    iv,
    aesEncryptCTR(creds.pairingEphemeralKeyPair.public, key, iv),
  ]);

  await sock.sendNode({
    tag: 'iq',
    attrs: {
      to: S_WHATSAPP_NET,
      type: 'set',
      id: sock.generateMessageTag(),
      xmlns: 'md',
    },
    content: [
      {
        tag: 'link_code_companion_reg',
        attrs: {
          jid: creds.me.id,
          stage: 'companion_hello',
          should_show_push_notification: 'true',
        },
        content: [
          {
            tag: 'link_code_pairing_wrapped_companion_ephemeral_pub',
            attrs: {},
            content: wrappedEphemeralPub,
          },
          {
            tag: 'companion_server_auth_key_pub',
            attrs: {},
            content: creds.noiseKey.public,
          },
          {
            tag: 'companion_platform_id',
            attrs: {},
            content: getCompanionPlatformId(BROWSER),
          },
          {
            tag: 'companion_platform_display',
            attrs: {},
            content: `${BROWSER[1]} (${BROWSER[0]})`,
          },
          {
            tag: 'link_code_pairing_nonce',
            attrs: {},
            content: Buffer.from([0]),
          },
        ],
      },
    ],
  });
  return pairingCode;
}

// WhatsApp's answer to a pairing code request. requestPairingCode returns as
// soon as the request is sent, before the answer arrives (170ms before, on the
// one live test), so a code WhatsApp refused would otherwise still be shown and
// could never work. Call it first: the answer can't be listened for afterwards.
// Accepted doesn't mean the number is on WhatsApp; a fictional one was accepted.
function pairingAccepted(sock: WASocket) {
  return new Promise<void>((resolve, reject) => {
    const accepted = () => {
      stop();
      resolve();
    };
    const refused = (node: BinaryNode) => {
      stop();
      const { code, text } = getBinaryNodeChild(node, 'error')?.attrs ?? {};
      reject(new PairingRefusedError(Number(code), text));
    };
    const stop = () => {
      sock.ws.off('CB:iq,,link_code_companion_reg', accepted);
      sock.ws.off('CB:iq,type:error', refused);
    };
    sock.ws.on('CB:iq,,link_code_companion_reg', accepted);
    sock.ws.on('CB:iq,type:error', refused);
  });
}

// Everything WhatsApp may call this number: its "@lid" and its phone JID.

// The status code Baileys closed a socket with, if any.
function closeCode(error: Error | undefined): number | undefined {
  return (error as { output?: { statusCode?: number } } | undefined)?.output
    ?.statusCode;
}

// Baileys' "Connection Closed": thrown before anything is written when the
// socket is no longer open, so sending again can't make a duplicate. A timeout
// isn't one of these: that message may well have reached WhatsApp.
export function connectionClosed(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  return (
    closeCode(err) === DisconnectReason.connectionClosed ||
    err.message === 'Connection Closed'
  );
}

function describeRestriction(lock: ReachoutTimelockState) {
  const ends = lock.timeEnforcementEnds?.toISOString();
  return `restriction ${lock.enforcementType}${ends ? ` until ${ends}` : ''}`;
}

// WhatsApp's reason for a logout and what led up to it. A restriction or a
// send just before points at WhatsApp; neither, at someone on the phone.
function describeLogout(error: Error | undefined, trace?: DeviceTrace) {
  const reason = (error as { data?: { attrs?: { type?: string } } } | undefined)
    ?.data?.attrs?.type;
  const secondsSince = (at: number) => Math.round((Date.now() - at) / 1000);
  return [
    reason ?? error?.message ?? 'no reason given',
    trace?.openedAt
      ? `${secondsSince(trace.openedAt)}s after connecting`
      : 'before connecting',
    trace?.sentAt
      ? `last send ${secondsSince(trace.sentAt)}s earlier`
      : 'nothing sent on this connection',
    trace?.restriction ?? 'no restriction notice',
  ].join(', ');
}

// The most recently used entries, the oldest dropped past max. It has the
// get/set/clear that Baileys' LIDMappingStore calls on its cache.
class RecentCache<V> {
  private readonly entries = new Map<string, V>();

  constructor(private readonly max: number) {}

  get(key: string): V | undefined {
    const value = this.entries.get(key);
    if (value !== undefined) {
      // Re-inserting moves it to the end; the first key is the oldest.
      this.entries.delete(key);
      this.entries.set(key, value);
    }
    return value;
  }

  set(key: string, value: V) {
    this.entries.delete(key);
    this.entries.set(key, value);
    if (this.entries.size > this.max) {
      const [oldest] = this.entries.keys();
      this.entries.delete(oldest);
    }
    return this;
  }

  delete(key: string) {
    this.entries.delete(key);
  }

  clear() {
    this.entries.clear();
  }
}

// WhatsApp's request to drop one linked device, the one Baileys' logout()
// sends, but awaited: query() resolves only once WhatsApp has answered.
function removeDevice(sock: WASocket, jid: string) {
  return sock.query(
    {
      tag: 'iq',
      attrs: { to: S_WHATSAPP_NET, type: 'set', xmlns: 'md' },
      content: [
        {
          tag: 'remove-companion-device',
          attrs: { jid, reason: 'user_initiated' },
        },
      ],
    },
    UNLINK_TIMEOUT_MS,
  );
}
