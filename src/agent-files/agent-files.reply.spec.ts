import type { BaseMessage } from '@langchain/core/messages';
import type { ConfigService } from '@nestjs/config';
import type { IndexerService } from '../knowledge-bases/indexer.service';
import type { OrdersService } from '../orders/orders.service';
import type { PrismaService } from '../prisma/prisma.service';
import type { ChatToolbox } from '../tools/chat-toolbox';
import {
  ChatResponderService,
  type IncomingChat,
} from '../whatsapp/chat-responder.service';
import type { AgentFilesService } from './agent-files.service';
import type { OutgoingFile } from './agent-files.types';

// A whole reply with the model scripted: what the person receives, and what the
// thread and the agent's memory keep.

jest.mock('@nestjs/config', () => ({ ConfigService: class {} }));
jest.mock('../knowledge-bases/indexer.service', () => ({
  IndexerService: class {},
}));
jest.mock('../orders/orders.service', () => ({ OrdersService: class {} }));
jest.mock('../activity/activity');

// What the model does next: which file_ids it asks for, and the text it writes.
const script = { fileIds: [] as string[], text: '' };
const modelCalls: { prompt: string; messages: BaseMessage[] }[] = [];
// No language set: the reply language guard never rewrites here.
jest.mock('../whatsapp/reply-language', () => ({
  ...jest.requireActual<object>('../whatsapp/reply-language'),
  createLanguageGuard: () => ({
    languageOf: () => Promise.resolve(''),
    customerLanguageOf: () => Promise.resolve(''),
    inLanguage: (text: string) => Promise.resolve({ text, rewritten: false }),
  }),
}));
jest.mock('../whatsapp/reply-agent', () => ({
  CHAT_REMEMBER_MESSAGES: 40,
  CHAT_TRANSCRIPT_MESSAGES: 60,
  REPLY_RULES: 'Rules for every reply.',
  SHORT_REPLY_STYLE: 'Reply short.',
  createConfirmationCheck: () => () =>
    Promise.resolve({ confirmed: false, missing: '' }),
  createReplyAgent: () => ({
    invoke: async (
      { messages }: { messages: BaseMessage[] },
      { context }: { context: { prompt: string; toolbox: ChatToolbox | null } },
    ) => {
      modelCalls.push({ prompt: context.prompt, messages });
      for (const file_id of script.fileIds) {
        await context.toolbox!.run('send_file', { file_id });
      }
      return { reply: script.text };
    },
  }),
}));

// The thread as it's saved: what the next reply reads.
const saved: { seq: number; role: string; text: string; at: Date }[] = [];
type Turn = { userMessage: string; assistantMessage?: string };
const recordChatTurn = jest.fn((_prisma: unknown, turn: Turn) => {
  for (const [role, text] of [
    ['user', turn.userMessage],
    ['assistant', turn.assistantMessage],
  ]) {
    if (text) {
      saved.push({ seq: saved.length, role: role!, text, at: new Date() });
    }
  }
  return Promise.resolve();
});
jest.mock('../chat-conversations/chat-conversations.store', () => ({
  recordChatTurn: (prisma: unknown, turn: Turn) => recordChatTurn(prisma, turn),
  chatTranscript: () => Promise.resolve({ rows: [...saved] }),
  resolvePeerPhones: (_: unknown, rows: unknown[]) => Promise.resolve(rows),
  appendMessage: () => Promise.resolve(),
  ensureConversation: () => Promise.resolve('thread'),
}));

const MENU = {
  id: 'row-1',
  file_name: 'menu.pdf',
  mime_type: 'application/pdf',
  size_bytes: 9,
  description: 'When someone asks for the menu',
  group_id: null as string | null,
  created_at: '2026-11-06T00:00:00Z',
};
const BYTES = Buffer.from('%PDF-1.7');

function setup(
  files: Partial<AgentFilesService>,
  extra: {
    agent?: Record<string, unknown>;
    orders?: Partial<OrdersService>;
  } = {},
) {
  const prisma = {
    chatAgent: {
      findFirst: () =>
        Promise.resolve({
          id: 'agent-1',
          userId: 'user-1',
          agentName: 'Sales',
          systemPrompt: 'You sell burgers.',
          agentRules: '',
          shortReplies: false,
          orderEnabled: false,
          orderInstructions: '',
          tools: [],
          knowledgeBases: [],
          phoneNumber: { phoneNumber: '+8801700000000' },
          user: { email: 'owner@example.com' },
          ...extra.agent,
        }),
      updateMany: jest.fn(() => Promise.resolve({ count: 1 })),
    },
    chatConversation: { count: () => Promise.resolve(0) },
    $queryRaw: () => Promise.resolve([{ count: 1, group_count: 0 }]),
  };
  const responder = new ChatResponderService(
    prisma as unknown as PrismaService,
    { get: () => 'key' } as unknown as ConfigService,
    { enabled: false } as unknown as IndexerService,
    (extra.orders ?? {}) as OrdersService,
    files as AgentFilesService,
  );
  const send = jest.fn(() => Promise.resolve());
  const sendFile = jest.fn(() => Promise.resolve());
  const chat: IncomingChat = {
    phoneNumberId: 'number-1',
    peerJid: '111@lid',
    text: 'send the menu',
    send,
    sendFile,
    setTyping: () => Promise.resolve(),
  };
  // The burst wait is someone else's concern here.
  const answer = (message = chat) =>
    (
      responder as unknown as { answer(c: IncomingChat[]): Promise<void> }
    ).answer([message]);
  return { prisma, send, sendFile, chat, answer };
}

const withMenu = () => ({
  listForReply: jest.fn(() => Promise.resolve([MENU])),
  content: jest.fn(() =>
    Promise.resolve({
      fileName: 'menu.pdf',
      mimeType: 'application/pdf',
      data: BYTES,
    }),
  ),
});

describe('an agent sending a file', () => {
  beforeEach(() => {
    saved.length = 0;
    jest.clearAllMocks();
    modelCalls.length = 0;
    script.fileIds = [];
    script.text = '';
  });

  it('sends and saves the reply as the agent wrote it', async () => {
    const { send, answer } = setup({ listForReply: () => Promise.resolve([]) });
    script.text = 'Yes, walk-ins are welcome! We sell burgers.';
    await answer();
    expect(send).toHaveBeenCalledWith(
      'Yes, walk-ins are welcome! We sell burgers.',
    );
    expect(recordChatTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        assistantMessage: 'Yes, walk-ins are welcome! We sell burgers.',
      }),
    );
  });

  it('delivers the file and the text; only the record says which file', async () => {
    const files = withMenu();
    const { send, sendFile, answer } = setup(files);
    script.fileIds = ['file_1'];
    script.text = '📎 Here is our menu!';
    await answer();

    expect(sendFile).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'row-1',
        fileName: 'menu.pdf',
        mimeType: 'application/pdf',
      }),
    );
    // The bytes are only read if the send asks for them.
    expect(files.content).not.toHaveBeenCalled();
    const [file] = (sendFile.mock.calls as unknown as [OutgoingFile][])[0];
    expect(await file.load()).toBe(BYTES);
    expect(files.content).toHaveBeenCalledWith('agent-1', 'row-1');
    expect(send).toHaveBeenCalledWith('Here is our menu!');
    expect(recordChatTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        userMessage: 'send the menu',
        assistantMessage: '📎 menu.pdf\nHere is our menu!',
      }),
    );
    expect(modelCalls[0].prompt).toContain('- file_1 (menu.pdf): When someone');
  });

  it('sends a set of images together under its one note', async () => {
    const photo = (id: string, name: string) => ({
      ...MENU,
      id,
      file_name: name,
      mime_type: 'image/jpeg',
      description: 'When someone asks for guitar photos',
      group_id: 'set-1',
    });
    const files = {
      listForReply: jest.fn(() =>
        Promise.resolve([
          MENU,
          photo('row-2', 'blue.jpg'),
          photo('row-3', 'red.jpg'),
        ]),
      ),
      content: jest.fn(() =>
        Promise.resolve({ fileName: 'x', mimeType: 'image/jpeg', data: BYTES }),
      ),
    };
    const { sendFile, answer } = setup(files);
    script.fileIds = ['file_2'];
    script.text = 'Here are the guitars';
    await answer();

    expect(
      (sendFile.mock.calls as unknown as [OutgoingFile][]).map(
        ([file]) => file.id,
      ),
    ).toEqual(['row-2', 'row-3']);
    expect(modelCalls[0].prompt).toContain(
      '- file_2 (2 photos: blue.jpg, red.jpg): When someone asks for guitar photos',
    );
    expect(modelCalls[0].prompt).not.toContain('file_3');
    expect(recordChatTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        assistantMessage:
          '📎 2 photos: blue.jpg, red.jpg\nHere are the guitars',
      }),
    );
  });

  it('keeps a photo for orders even when the agent does not read photos', async () => {
    const keepPhoto = jest.fn(() => Promise.resolve(undefined));
    const photo = Buffer.from([0xff, 0xd8, 0xff, 1]);
    const orderTool = { tool: { type: 'order' } };
    const { answer, chat, send } = setup(withMenu(), {
      agent: { orderEnabled: true, tools: [orderTool], imagesEnabled: false },
      orders: { keepPhoto },
    });
    await answer({
      ...chat,
      text: '',
      media: {
        kind: 'image',
        mimetype: 'image/jpeg',
        bytes: photo.length,
        seconds: 0,
        download: () => Promise.resolve(photo),
      },
    });
    expect(keepPhoto).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        agentId: 'agent-1',
        phoneNumberId: 'number-1',
        peerJid: '111@lid',
        mimeType: 'image/jpeg',
        data: photo,
      }),
    );
    // A bare photo the agent can't read still goes unanswered, as before.
    expect(send).not.toHaveBeenCalled();
  });

  it('sends a photo for an open order on to the order-alert number', async () => {
    const photo = Buffer.from([0xff, 0xd8, 0xff, 1]);
    const keepPhoto = jest.fn(() =>
      Promise.resolve({
        id: 'ph-9',
        mimeType: 'image/jpeg',
        orderId: 'order-1',
        orderNumber: 1001,
      }),
    );
    const { answer, chat } = setup(withMenu(), {
      agent: {
        orderEnabled: true,
        tools: [{ tool: { type: 'order' } }],
        imagesEnabled: false,
        orderNotifyPhone: '+8801711111111',
      },
      orders: { keepPhoto },
    });
    const sendTo = jest.fn(() => Promise.resolve());
    const sendPhotosTo = jest.fn((phone: string, files: OutgoingFile[]) => {
      void phone;
      void files;
      return Promise.resolve();
    });
    await answer({
      ...chat,
      text: '',
      sendTo,
      sendPhotosTo,
      media: {
        kind: 'image',
        mimetype: 'image/jpeg',
        bytes: photo.length,
        seconds: 0,
        download: () => Promise.resolve(photo),
      },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(sendTo).toHaveBeenCalledWith(
      '+8801711111111',
      '📷 *New photo for order #1001*',
    );
    expect(sendPhotosTo.mock.calls[0][1].map((f) => f.fileName)).toEqual([
      'order-1001-1.jpg',
    ]);
  });

  it('keeps no photo where the agent takes no orders', async () => {
    const keepPhoto = jest.fn(() => Promise.resolve(undefined));
    const { answer, chat } = setup(withMenu(), {
      agent: { imagesEnabled: false },
      orders: { keepPhoto },
    });
    await answer({
      ...chat,
      text: '',
      media: {
        kind: 'image',
        mimetype: 'image/jpeg',
        bytes: 4,
        seconds: 0,
        download: () => Promise.resolve(Buffer.from([1, 2, 3, 4])),
      },
    });
    expect(keepPhoto).not.toHaveBeenCalled();
  });

  it('sends a set as one album where the chat can', async () => {
    const photo = (id: string) => ({
      ...MENU,
      id,
      file_name: `${id}.jpg`,
      mime_type: 'image/jpeg',
      group_id: 'set-1',
    });
    const { sendFile, answer, chat } = setup({
      listForReply: jest.fn(() =>
        Promise.resolve([photo('row-2'), photo('row-3')]),
      ),
      content: jest.fn(),
    });
    const sendAlbum = jest.fn((files: OutgoingFile[]) => {
      void files;
      return Promise.resolve();
    });
    script.fileIds = ['file_1'];
    script.text = 'Here they are';
    await answer({ ...chat, sendAlbum });
    expect(sendFile).not.toHaveBeenCalled();
    expect(sendAlbum.mock.calls[0][0].map((file) => file.id)).toEqual([
      'row-2',
      'row-3',
    ]);
  });

  it('remembers on the next reply that the file went out', async () => {
    const { answer, chat } = setup(withMenu());
    script.fileIds = ['file_1'];
    script.text = 'Here it is';
    await answer();
    script.fileIds = [];
    script.text = 'You are welcome';
    await answer({ ...chat, text: 'thanks' });
    const history = modelCalls[1].messages.map((m) => m.text);
    expect(history).toContain('📎 menu.pdf\nHere it is');
  });

  it('counts a file with no words as a reply', async () => {
    const { prisma, send, sendFile, answer } = setup(withMenu());
    script.fileIds = ['file_1'];
    await answer();
    expect(sendFile).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();
    expect(prisma.chatAgent.updateMany).not.toHaveBeenCalled();
    expect(recordChatTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ assistantMessage: '📎 menu.pdf' }),
    );
  });

  it('records no file when the send failed', async () => {
    const { send, sendFile, answer } = setup(withMenu());
    sendFile.mockRejectedValueOnce(new Error('offline'));
    script.fileIds = ['file_1'];
    script.text = 'Sorry, I could not send it right now.';
    await answer();
    expect(send).toHaveBeenCalledTimes(1);
    expect(recordChatTurn).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        assistantMessage: 'Sorry, I could not send it right now.',
      }),
    );
  });

  it('still answers when the files cannot be read', async () => {
    const { send, sendFile, answer } = setup({
      listForReply: () => Promise.reject(new Error('connection refused')),
    });
    script.text = 'Hello!';
    await answer();
    expect(send).toHaveBeenCalledWith('Hello!');
    expect(sendFile).not.toHaveBeenCalled();
    expect(modelCalls[0].prompt).not.toContain('send_file');
  });

  it('adds nothing to the prompt of an agent with no files', async () => {
    const { send, answer } = setup({
      listForReply: () => Promise.resolve([]),
    });
    script.text = 'Hello!';
    await answer();
    expect(send).toHaveBeenCalledWith('Hello!');
    expect(modelCalls[0].prompt).not.toContain('send_file');
  });

  it("sends the owner's prompt alone, with no rules of ours added", async () => {
    const { answer } = setup({ listForReply: () => Promise.resolve([]) });
    script.text = 'Hello!';
    await answer();
    expect(modelCalls[0].prompt).toBe('You sell burgers.');
  });

  it("adds the short-reply style last while the owner's switch is on", async () => {
    const { prisma, answer } = setup({
      listForReply: () => Promise.resolve([]),
    });
    const row = await prisma.chatAgent.findFirst();
    prisma.chatAgent.findFirst = () =>
      Promise.resolve({
        ...row,
        agentRules: 'No discounts.',
        shortReplies: true,
      });
    script.text = 'Hello!';
    await answer();
    expect(modelCalls[0].prompt).toBe(
      'You sell burgers.\n\nNo discounts.\n\nReply short.',
    );
  });

  it("puts the owner's Agent Rules right after their prompt", async () => {
    const { prisma, answer } = setup({
      listForReply: () => Promise.resolve([]),
    });
    const row = await prisma.chatAgent.findFirst();
    prisma.chatAgent.findFirst = () =>
      Promise.resolve({ ...row, agentRules: '  Never offer discounts.  ' });
    script.text = 'Hello!';
    await answer();
    expect(modelCalls[0].prompt).toBe(
      'You sell burgers.\n\nNever offer discounts.',
    );
  });
});
