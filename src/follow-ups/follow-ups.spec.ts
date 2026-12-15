import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { PGLiteSocketServer } from '@electric-sql/pglite-socket';
import type { INestApplication } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import request from 'supertest';
import { ClerkAuthGuard } from '../auth/auth.guard';
import { appendMessage } from '../chat-conversations/chat-conversations.store';
import { PrismaClient } from '../generated/prisma/client';
import type { PrismaService } from '../prisma/prisma.service';
import type { ChatResponderService } from '../whatsapp/chat-responder.service';
import type { WhatsAppService } from '../whatsapp/whatsapp.service';
import { FollowUpsController } from './follow-ups.controller';
import { FollowUpsService } from './follow-ups.service';
import { PhoneChatImporter } from './phone-chats';

// Baileys is ESM-only; the importer needs just its JID and message helpers.
jest.mock('baileys', () => {
  const bare = (jid: string) => jid.replace(/:\d+(?=@)/, '');
  return {
    __esModule: true,
    isLidUser: (jid?: string) => !!jid?.endsWith('@lid'),
    isPnUser: (jid?: string) => !!jid?.endsWith('@s.whatsapp.net'),
    jidDecode: (jid?: string) =>
      jid
        ? { user: bare(jid).split('@')[0], server: jid.split('@')[1] }
        : undefined,
    jidNormalizedUser: (jid?: string) => (jid ? bare(jid) : ''),
    normalizeMessageContent: (message: unknown) => message,
    toNumber: (value: unknown) => Number(value),
  };
});
jest.mock('@nestjs/config', () => ({ ConfigService: class {} }));
jest.mock('../auth/auth.guard', () => {
  const { createParamDecorator } =
    jest.requireActual<typeof import('@nestjs/common')>('@nestjs/common');
  return {
    ClerkAuthGuard: class {},
    CurrentUser: createParamDecorator((_data, context) => ({
      id: context
        .switchToHttp()
        .getRequest<{ headers: Record<string, string> }>().headers[
        'x-test-account'
      ],
    })),
  };
});
jest.mock('../prisma/prisma.service', () => ({ PrismaService: class {} }));
jest.mock('../whatsapp/chat-responder.service', () => ({
  ChatResponderService: class {},
}));
jest.mock('../whatsapp/whatsapp.service', () => ({
  WhatsAppService: class {},
  NumberNotConnectedError: class extends Error {},
}));
const mockReview = jest.fn();
jest.mock('./follow-up-model', () => ({
  createFollowUpReviewer: () => mockReview,
}));
jest.setTimeout(60_000);

const migrations = join(__dirname, '..', '..', 'prisma', 'migrations');
const settings = {
  prompt: 'Follow up on unanswered orders',
  intervalHours: 5,
  enabled: false,
};
const sendText = jest.fn();
let db: PGlite;
let socket: PGLiteSocketServer;
let prisma: PrismaClient;
let store: PrismaService;
let service: FollowUpsService;
let app: INestApplication;

beforeAll(async () => {
  db = await PGlite.create();
  for (const folder of readdirSync(migrations, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()) {
    await db.exec(
      readFileSync(join(migrations, folder, 'migration.sql'), 'utf8'),
    );
  }
  socket = new PGLiteSocketServer({ db, port: 55497, host: '127.0.0.1' });
  await socket.start();
  prisma = new PrismaClient({
    adapter: new PrismaPg({
      connectionString:
        'postgresql://postgres:postgres@127.0.0.1:55497/postgres',
      max: 1,
    }),
  });
  store = prisma as unknown as PrismaService;
  service = new FollowUpsService(
    store,
    { get: () => 'fixture-key' } as unknown as ConfigService,
    { sendText } as unknown as WhatsAppService,
    {
      hasPendingReply: () => false,
      sendWithFollowUpQuota: async (
        _agent: unknown,
        send: () => Promise<boolean>,
      ) => ((await send()) ? 'sent' : 'skipped'),
    } as unknown as ChatResponderService,
    new PhoneChatImporter(store, {
      onHistory: () => undefined,
      requestPhoneHistory: () => Promise.resolve(),
    } as unknown as WhatsAppService),
  );
  const module = await Test.createTestingModule({
    controllers: [FollowUpsController],
    providers: [{ provide: FollowUpsService, useValue: service }],
  })
    .overrideGuard(ClerkAuthGuard)
    .useValue({ canActivate: () => true })
    .compile();
  app = module.createNestApplication();
  await app.init();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
  await socket.stop();
  await db.close();
});

let nextAccount = 0;
async function account() {
  const suffix = String(++nextAccount);
  const owner = await prisma.user.create({
    data: {
      email: `follow-up-${suffix}@example.com`,
      oauthId: `follow-up-${suffix}`,
    },
  });
  const number = await prisma.phoneNumber.create({
    data: {
      phoneNumber: `+1202555010${suffix}`,
      userId: owner.id,
      status: 'connected',
    },
  });
  const agent = await prisma.chatAgent.create({
    data: {
      userId: owner.id,
      phoneNumberId: number.id,
      agentName: 'Orders',
      status: 'active',
    },
  });
  const thread = await prisma.chatConversation.create({
    data: {
      userId: owner.id,
      phoneNumberId: number.id,
      chatAgentId: agent.id,
      peerJid: '111@lid',
      peerName: 'Customer',
    },
  });
  await appendMessage(store, thread.id, 'user', 'Is my order ready?');
  await appendMessage(
    store,
    thread.id,
    'assistant',
    'Would you like to pick it up today?',
  );
  return { userId: owner.id, numberId: number.id, threadId: thread.id };
}

async function due(numberId: string) {
  await prisma.chatFollowUp.update({
    where: { phoneNumberId: numberId },
    data: { nextRunAt: new Date(0) },
  });
  await service['tick']();
}

async function waitForReview(userId: string, numberId: string) {
  for (let attempts = 0; attempts < 100; attempts += 1) {
    const result = await service.get(userId, numberId, 1);
    if (
      result.config?.last_run_at &&
      !result.config.running &&
      !result.config.queued
    )
      return result;
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error('Review did not finish');
}

beforeEach(() => {
  sendText.mockReset().mockResolvedValue(undefined);
  mockReview.mockReset().mockResolvedValue({
    reason: 'Pickup is still undecided.',
    message: 'Would you still like to pick up the order?',
  });
});

it('saves per-number settings and previews only the owner’s stored conversation without sending', async () => {
  const owner = await account();
  const other = await account();
  const path = `/v1/dashboard/follow-ups/${owner.numberId}`;
  const http = () => request(app.getHttpServer() as never);
  const payload = {
    prompt: settings.prompt,
    interval_hours: settings.intervalHours,
    enabled: false,
  };
  await http().get(path).set('x-test-account', other.userId).expect(404);
  await http()
    .put(path)
    .set('x-test-account', other.userId)
    .send(payload)
    .expect(404);
  await http()
    .put(path)
    .set('x-test-account', owner.userId)
    .send(payload)
    .expect(200);
  await http()
    .post(`${path}/review`)
    .set('x-test-account', owner.userId)
    .expect(202);
  const result = await waitForReview(owner.userId, owner.numberId);
  expect(result.config).toMatchObject({
    interval_hours: 5,
    enabled: false,
    next_run_at: null,
  });
  expect(result.results).toEqual([
    expect.objectContaining({
      conversation_id: owner.threadId,
      status: 'draft',
    }),
  ]);
  expect(sendText).not.toHaveBeenCalled();
});

it('sends on the scheduled number, records the message and prevents repeated or stale follow-ups', async () => {
  const owner = await account();
  await service.save(owner.userId, owner.numberId, {
    ...settings,
    enabled: true,
  });
  await due(owner.numberId);
  expect(sendText).toHaveBeenCalledTimes(1);
  expect(sendText).toHaveBeenCalledWith(
    owner.userId,
    owner.numberId,
    '111@lid',
    'Would you still like to pick up the order?',
  );
  expect(
    await prisma.chatMessage.count({
      where: { conversationId: owner.threadId, role: 'assistant' },
    }),
  ).toBe(2);
  const state = await service.get(owner.userId, owner.numberId, 1);
  expect(state.counts).toEqual({ sent: 1 });
  expect(state.config?.next_run_at?.getTime()).toBeGreaterThan(
    Date.now() + 4 * 3_600_000,
  );

  await due(owner.numberId);
  expect(sendText).toHaveBeenCalledTimes(1);
  expect((await service.get(owner.userId, owner.numberId, 1)).counts).toEqual({
    skipped: 1,
  });

  await appendMessage(
    store,
    owner.threadId,
    'user',
    'Which day can I collect it?',
  );
  mockReview.mockImplementationOnce(async () => {
    await appendMessage(
      store,
      owner.threadId,
      'user',
      'I collected it already. Thanks!',
    );
    return {
      reason: 'Pickup may be undecided.',
      message: 'Would you still like to pick up the order?',
    };
  });
  await due(owner.numberId);
  expect(sendText).toHaveBeenCalledTimes(1);
  expect((await service.get(owner.userId, owner.numberId, 1)).counts).toEqual({
    skipped: 1,
  });
});

it('sends an owner-approved draft once, with edits, and the schedule does not repeat it', async () => {
  const owner = await account();
  const other = await account();
  await service.save(owner.userId, owner.numberId, settings);
  await service.requestReview(owner.userId, owner.numberId);
  await waitForReview(owner.userId, owner.numberId);
  const path = `/v1/dashboard/follow-ups/${owner.numberId}/results/${owner.threadId}/send`;
  const http = () => request(app.getHttpServer() as never);

  await http().post(path).set('x-test-account', other.userId).expect(404);
  expect(sendText).not.toHaveBeenCalled();

  const sent = await http()
    .post(`${path}?status=sent`)
    .set('x-test-account', owner.userId)
    .send({ message: 'Hi! Is the order still on for today?' })
    .expect(201);
  expect(sendText).toHaveBeenCalledWith(
    owner.userId,
    owner.numberId,
    '111@lid',
    'Hi! Is the order still on for today?',
  );
  expect((sent.body as { data: { results: unknown[] } }).data.results).toEqual([
    expect.objectContaining({
      status: 'sent',
      conversation_id: owner.threadId,
    }),
  ]);
  await http().post(path).set('x-test-account', owner.userId).expect(409);
  expect(sendText).toHaveBeenCalledTimes(1);

  await service.save(owner.userId, owner.numberId, {
    ...settings,
    enabled: true,
  });
  await due(owner.numberId);
  expect(sendText).toHaveBeenCalledTimes(1);
  expect((await service.get(owner.userId, owner.numberId, 1)).counts).toEqual({
    skipped: 1,
  });
});

it('refuses a draft the customer has replied after', async () => {
  const owner = await account();
  await service.save(owner.userId, owner.numberId, settings);
  await service.requestReview(owner.userId, owner.numberId);
  await waitForReview(owner.userId, owner.numberId);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await appendMessage(store, owner.threadId, 'user', 'Never mind, got it.');
  await expect(
    service.sendDraft(owner.userId, owner.numberId, owner.threadId),
  ).rejects.toThrow();
  expect(sendText).not.toHaveBeenCalled();
});

const hours = (n: number) => new Date(Date.now() - n * 3_600_000);

it('imports only recent 1:1 phone chats, for follow-ups only', async () => {
  const owner = await account();
  let listener:
    | ((id: string, sock: unknown, history: unknown) => Promise<void>)
    | undefined;
  const importer = new PhoneChatImporter(store, {
    onHistory: (fn: typeof listener) => {
      listener = fn;
    },
    requestPhoneHistory: () => Promise.resolve(),
  } as unknown as WhatsAppService);
  importer.onModuleInit();
  await importer.start(owner.userId, owner.numberId);
  const at = (h: number) => Math.floor(hours(h).getTime() / 1000);
  const sock = {
    user: { id: '8801000000000:5@s.whatsapp.net' },
    signalRepository: {
      lidMapping: {
        getPNForLID: () => Promise.resolve(null),
        getLIDForPN: () => Promise.resolve(null),
      },
    },
  };
  await listener?.(owner.numberId, sock, {
    chats: [],
    contacts: [{ id: '222@lid', name: 'Rina' }],
    lidPnMappings: [{ lid: '222@lid', pn: '8801711111111@s.whatsapp.net' }],
    isLatest: true,
    messages: [
      {
        key: { remoteJid: '222@lid', id: 'a', fromMe: false },
        messageTimestamp: at(30),
        message: { conversation: 'Price of the red dress?' },
      },
      {
        key: { remoteJid: '222@lid', id: 'b', fromMe: true },
        messageTimestamp: at(29),
        message: { conversation: '1,200 BDT' },
      },
      {
        key: { remoteJid: '333@lid', id: 'c', fromMe: false },
        messageTimestamp: at(24 * 60),
        message: { conversation: 'too old' },
      },
      {
        key: { remoteJid: '123@g.us', id: 'd', fromMe: false },
        messageTimestamp: at(2),
        message: { conversation: 'group' },
      },
    ],
  });
  const rows = await prisma.chatFollowUpPhoneChat.findMany({
    where: { phoneNumberId: owner.numberId },
  });
  expect(rows).toEqual([
    expect.objectContaining({
      peerJid: '222@lid',
      altJid: '8801711111111@s.whatsapp.net',
      peerName: 'Rina',
      peerPhone: '+8801711111111',
    }),
  ]);
  expect(rows[0].messages).toHaveLength(2);
  expect((await importer.status(owner.numberId)).state).toBe('done');
  // Not a conversation: the Conversations page and the agent never see it.
  expect(
    await prisma.chatConversation.count({
      where: { phoneNumberId: owner.numberId, peerJid: '222@lid' },
    }),
  ).toBe(0);
});

async function phoneChat(numberId: string, peerJid: string, altJid?: string) {
  return prisma.chatFollowUpPhoneChat.create({
    data: {
      phoneNumberId: numberId,
      peerJid,
      altJid,
      peerName: 'Rina',
      messages: [
        {
          id: 'a',
          from_me: false,
          text: 'Price of the red dress?',
          at: hours(30).toISOString(),
        },
        {
          id: 'b',
          from_me: true,
          text: '1,200 BDT',
          at: hours(29).toISOString(),
        },
      ],
      lastMessageAt: hours(29),
      lastCustomerAt: hours(30),
    },
  });
}

it('follows up imported phone chats once, and leaves chats on the Conversations page to that pass', async () => {
  const owner = await account();
  await phoneChat(owner.numberId, '222@lid');
  // Same customer as the app conversation ('111@lid'), under their number.
  await phoneChat(owner.numberId, '8801700000000@s.whatsapp.net', '111@lid');
  await service.save(owner.userId, owner.numberId, {
    ...settings,
    enabled: true,
  });
  await due(owner.numberId);

  const phoneSends = sendText.mock.calls.filter(
    (call) => call[2] === '222@lid',
  );
  expect(phoneSends).toHaveLength(1);
  expect(
    sendText.mock.calls.some(
      (call) => call[2] === '8801700000000@s.whatsapp.net',
    ),
  ).toBe(false);
  const row = await prisma.chatFollowUpPhoneChat.findUniqueOrThrow({
    where: {
      phoneNumberId_peerJid: {
        phoneNumberId: owner.numberId,
        peerJid: '222@lid',
      },
    },
  });
  expect(row.status).toBe('sent');
  expect(row.messages).toHaveLength(3);
  const state = await service.get(owner.userId, owner.numberId, 1);
  expect(state.results).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        conversation_id: 'phone:222@lid',
        source: 'phone',
        status: 'sent',
      }),
    ]),
  );
  expect(
    state.results.some(
      (r) => r.conversation_id === 'phone:8801700000000@s.whatsapp.net',
    ),
  ).toBe(false);

  await due(owner.numberId);
  expect(
    sendText.mock.calls.filter((call) => call[2] === '222@lid'),
  ).toHaveLength(1);
});

it('sends an approved draft for an imported phone chat', async () => {
  const owner = await account();
  await phoneChat(owner.numberId, '444@lid');
  await service.save(owner.userId, owner.numberId, settings);
  await service.requestReview(owner.userId, owner.numberId);
  await waitForReview(owner.userId, owner.numberId);
  expect(sendText).not.toHaveBeenCalled();

  await service.sendDraft(
    owner.userId,
    owner.numberId,
    'phone:444@lid',
    'Still want the red dress?',
  );
  expect(sendText).toHaveBeenCalledWith(
    owner.userId,
    owner.numberId,
    '444@lid',
    'Still want the red dress?',
  );
  await expect(
    service.sendDraft(owner.userId, owner.numberId, 'phone:444@lid'),
  ).rejects.toThrow();
  expect(sendText).toHaveBeenCalledTimes(1);
});
