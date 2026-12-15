import type { ConfigService } from '@nestjs/config';
import type { AgentFilesService } from '../agent-files/agent-files.service';
import type { IndexerService } from '../knowledge-bases/indexer.service';
import type { OrdersService } from '../orders/orders.service';
import type { PrismaService } from '../prisma/prisma.service';
import { ChatResponderService } from './chat-responder.service';

// Only what personSent touches is real; these modules don't load under Jest.
// No language set: the reply language guard never rewrites here.
jest.mock('./reply-language', () => ({
  ...jest.requireActual<object>('./reply-language'),
  createLanguageGuard: () => ({
    languageOf: () => Promise.resolve(''),
    customerLanguageOf: () => Promise.resolve(''),
    inLanguage: (text: string) => Promise.resolve({ text, rewritten: false }),
  }),
}));
jest.mock('./reply-agent', () => ({}));
jest.mock('@nestjs/config', () => ({ ConfigService: class {} }));
jest.mock('../knowledge-bases/indexer.service', () => ({
  IndexerService: class {},
}));
jest.mock('../orders/orders.service', () => ({ OrdersService: class {} }));

const SENT = {
  phoneNumberId: 'number-1',
  peerJids: ['111@lid'],
  peerJid: '111@lid',
  peerPhone: '+111',
  messageId: 'WA1',
  text: 'sent from the phone',
};

function setup(
  chatAgent: { id: string; status: string; aiOffOnRequest?: boolean } | null,
) {
  const prisma = {
    phoneNumber: {
      findUnique: jest.fn().mockResolvedValue({ userId: 'user-1', chatAgent }),
    },
    chatConversation: {
      updateMany: jest.fn().mockResolvedValue({ count: 1 }),
      update: jest.fn().mockResolvedValue({}),
      findFirst: jest
        .fn()
        .mockResolvedValue({ id: 'thread-1', peerJid: '111@lid' }),
    },
    $queryRaw: jest.fn().mockResolvedValue([{ id: 'thread-1', seq: 0 }]),
  };
  const responder = new ChatResponderService(
    prisma as unknown as PrismaService,
    { get: jest.fn() } as unknown as ConfigService,
    {} as IndexerService,
    {} as OrdersService,
    {} as AgentFilesService,
  );
  return { prisma, responder };
}

describe('messages sent from the phone', () => {
  it.each([
    ['an inactive agent', { id: 'agent-1', status: 'inactive' }],
    ['no agent', null],
  ])('saves nothing on a number with %s', async (_name, chatAgent) => {
    const { prisma, responder } = setup(chatAgent);
    await responder.personSent(SENT);
    expect(prisma.chatConversation.findFirst).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('saves on the thread while the agent is active', async () => {
    const { prisma, responder } = setup({ id: 'agent-1', status: 'active' });
    await responder.personSent(SENT);
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });
});

describe('"AI off" / "AI on" typed from the phone', () => {
  const SWITCH_ON = { id: 'agent-1', status: 'active', aiOffOnRequest: true };

  it('is an ordinary message while the agent has the switch off', async () => {
    const { prisma, responder } = setup({ id: 'agent-1', status: 'active' });
    await responder.personSent({ ...SENT, text: 'AI off' });
    expect(prisma.chatConversation.updateMany).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('switches the AI off for this customer only and saves nothing', async () => {
    const { prisma, responder } = setup(SWITCH_ON);
    await responder.personSent({
      ...SENT,
      peerJids: ['111@lid', '111@s.whatsapp.net'],
      text: 'AI off',
    });
    expect(prisma.chatConversation.updateMany).toHaveBeenCalledWith({
      where: {
        phoneNumberId: 'number-1',
        peerJid: { in: ['111@lid', '111@s.whatsapp.net'] },
      },
      data: { aiReplyEnabled: false, needsAttention: false },
    });
    expect(prisma.chatConversation.findFirst).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });

  it('opens the thread with the AI off when the customer has none yet', async () => {
    const { prisma, responder } = setup(SWITCH_ON);
    prisma.chatConversation.updateMany.mockResolvedValue({ count: 0 });
    await responder.personSent({ ...SENT, text: 'turn off AI' });
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
    expect(prisma.chatConversation.update).toHaveBeenCalledWith({
      where: { id: 'thread-1' },
      data: { aiReplyEnabled: false, needsAttention: false },
    });
  });

  it('switches it back on', async () => {
    const { prisma, responder } = setup(SWITCH_ON);
    await responder.personSent({ ...SENT, text: 'AI on' });
    expect(prisma.chatConversation.updateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: { aiReplyEnabled: true, needsAttention: false },
      }),
    );
  });

  it('treats an ordinary message as one, not a command', async () => {
    const { prisma, responder } = setup(SWITCH_ON);
    await responder.personSent({
      ...SENT,
      text: 'The AI was off yesterday, sorry',
    });
    expect(prisma.chatConversation.updateMany).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('does nothing on a number whose agent is inactive', async () => {
    const { prisma, responder } = setup({ ...SWITCH_ON, status: 'inactive' });
    await responder.personSent({ ...SENT, text: 'AI off' });
    expect(prisma.chatConversation.updateMany).not.toHaveBeenCalled();
  });
});
