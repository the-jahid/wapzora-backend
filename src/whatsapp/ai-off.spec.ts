import { ChatToolbox } from '../tools/chat-toolbox';
import { aiSwitchCommand, TURN_OFF_AI_FUNCTION } from './ai-off';

describe('the "AI off" command typed from the phone', () => {
  it.each([
    'AI off',
    'ai off',
    'AI OFF!',
    'Turn off AI',
    'turn the AI off please',
    'stop ai',
    'bot off',
    '#aioff',
    'A.I. off',
    'desligar IA',
    'IA desligada',
    'apagar el bot',
    'এআই বন্ধ',
    'এআই বন্ধ করো',
    'AI bondho koro',
    'AI band karo',
    'बॉट बंद करो',
  ])('reads %p as off', (text) => {
    expect(aiSwitchCommand(text)).toBe('off');
  });

  it.each([
    'AI on',
    'turn on the AI',
    '#aion',
    'ligar IA',
    'activar el bot',
    'এআই চালু',
    'AI chalu karo',
  ])('reads %p as on', (text) => {
    expect(aiSwitchCommand(text)).toBe('on');
  });

  it.each([
    '',
    'AI',
    'off',
    'Hello, the AI was off yesterday, sorry about that',
    'We turned the AI off',
    'can you stop the bot from sending messages',
    'ai on off',
    'Ok, our office is off on Sunday',
    'pode parar ai',
    'Thanks',
  ])('ignores %p', (text) => {
    expect(aiSwitchCommand(text)).toBeUndefined();
  });
});

describe('turn_off_ai', () => {
  const send = () => Promise.resolve();

  it('is offered when the chat can switch the AI off', () => {
    const box = ChatToolbox.for(
      [],
      'agent',
      send,
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      {
        turnOff: () => Promise.resolve(),
      },
    )!;
    expect(box.definitions().map((tool) => tool.function.name)).toEqual([
      TURN_OFF_AI_FUNCTION,
    ]);
  });

  it('is not offered without it (groups)', () => {
    expect(ChatToolbox.for([], 'agent', send, undefined, [])).toBeNull();
  });

  it('switches the AI off once per reply and says so', async () => {
    const turnOff = jest.fn().mockResolvedValue(undefined);
    const box = ChatToolbox.for(
      [],
      'agent',
      send,
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      {
        turnOff,
      },
    )!;
    const [first, second] = await Promise.all([
      box.run(TURN_OFF_AI_FUNCTION, {}),
      box.run(TURN_OFF_AI_FUNCTION, {}),
    ]);
    expect(turnOff).toHaveBeenCalledTimes(1);
    expect(first).toMatch(/now off in this chat only/);
    expect(second).toBe(first);
  });

  it("tells the model when it couldn't, and lets it try again", async () => {
    const turnOff = jest
      .fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce(undefined);
    const box = ChatToolbox.for(
      [],
      'agent',
      send,
      undefined,
      [],
      undefined,
      undefined,
      undefined,
      {
        turnOff,
      },
    )!;
    expect(await box.run(TURN_OFF_AI_FUNCTION, {})).toMatch(/could not/);
    expect(await box.run(TURN_OFF_AI_FUNCTION, {})).toMatch(/now off/);
  });
});
