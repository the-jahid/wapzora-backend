// Turning the AI off for one conversation from inside the chat (user request,
// 2026-12-01). Either side can ask:
// - the customer, in their own words and any language: the agent calls
//   turn_off_ai, which flips that conversation's switch
//   (chat_conversations.ai_reply_enabled), the same one the Conversations page
//   has, and flags it "Human needed" so the owner sees it;
// - the account holder, by typing a short command such as "AI off" (or "AI on"
//   to bring it back) to that customer from the number's own WhatsApp. That is
//   matched here in code, with no model, since a person on the phone isn't
//   talking to the agent.
// Only that one conversation changes: no other customer and no other number.
// Both only while the agent has chat_agents.ai_off_on_request on (Agent Rules >
// "Turn the AI off when asked", off by default).

export const TURN_OFF_AI_FUNCTION = 'turn_off_ai';

// The function's description is all the model is told: no prompt lines are
// added for it (user rule 2026-11-28: no extra prompt).
export const TURN_OFF_AI_DESCRIPTION =
  'Turns off the automatic AI replies in this chat only, so that only a person from the business answers this customer from now on. ' +
  'Call it only when the customer plainly asks for the AI, bot or automatic replies to be turned off or to stop in this chat. ' +
  'Not for anything else: a complaint, a question about whether they are talking to a bot, or asking to stop messages about something. ' +
  'After it, write one short last message saying the automatic replies are off and a person will answer here.';

export const TURN_OFF_AI_PARAMETERS = {
  type: 'object' as const,
  properties: {} as Record<string, never>,
  required: [] as string[],
};

// What the agent can do in one chat: switch the AI off for it. Absent in groups,
// which have their own switch.
export type ChatAiOff = { turnOff: () => Promise<void> };

// The words a phone command is made of. Every word of the message has to be
// one of these, so an ordinary message that happens to contain "ai" and "off"
// is never taken for a command.
const AI_WORDS = new Set([
  'ai',
  'a.i',
  'bot',
  'chatbot',
  'robot',
  'robo',
  'robô',
  'ia',
  'autoreply',
  'auto-reply',
  'এআই',
  'বট',
  'एआई',
  'बॉट',
  'बोट',
]);

const OFF_WORDS = new Set([
  'off',
  'stop',
  'pause',
  'disable',
  'deactivate',
  // Portuguese
  'desligar',
  'desliga',
  'desligue',
  'desligado',
  'desligada',
  'desativar',
  'desative',
  'desativa',
  'desativado',
  'desativada',
  // Spanish
  'apagar',
  'apaga',
  'apague',
  'apagado',
  'apagada',
  'desactivar',
  'desactiva',
  'desactive',
  'detener',
  // Bangla / Hindi
  'বন্ধ',
  'bondho',
  'bondo',
  'बंद',
  'band',
  'bandh',
]);

const ON_WORDS = new Set([
  'on',
  'start',
  'resume',
  'enable',
  'activate',
  // Portuguese
  'ligar',
  'liga',
  'ligue',
  'ligado',
  'ligada',
  'ativar',
  'ative',
  'ativa',
  'ativado',
  'ativada',
  // Spanish
  'encender',
  'enciende',
  'encienda',
  'activar',
  'activa',
  'active',
  'activado',
  'activada',
  // Bangla / Hindi
  'চালু',
  'chalu',
  'चालू',
  'शुरू',
]);

// Words that may sit around the command ("turn the AI off please").
const FILLER_WORDS = new Set([
  'turn',
  'switch',
  'the',
  'please',
  'pls',
  'now',
  'for',
  'this',
  'chat',
  'here',
  'o',
  'a',
  'la',
  'el',
  'de',
  'do',
  'da',
  'por',
  'favor',
  'agora',
  'ahora',
  'aqui',
  'aquí',
  'করো',
  'কর',
  'করুন',
  'koro',
  'kor',
  'korun',
  'karo',
  'kar',
  'karein',
  'करो',
  'कर',
  'करें',
  'दो',
]);

// Run together, as in "#aioff".
const JOINED: Record<string, 'off' | 'on'> = {
  aioff: 'off',
  aion: 'on',
  botoff: 'off',
};

const MAX_COMMAND_WORDS = 6;

// 'off' or 'on' when the whole message is a command to switch the AI for this
// chat, else undefined.
export function aiSwitchCommand(text: string): 'off' | 'on' | undefined {
  const words = text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\p{M}.\-\s]/gu, ' ')
    .replace(/(?<![\p{L}])[.-]|[.-](?![\p{L}])/gu, ' ')
    .split(/\s+/)
    .filter(Boolean);
  if (!words.length || words.length > MAX_COMMAND_WORDS) return undefined;
  if (words.length === 1 && JOINED[words[0]]) return JOINED[words[0]];

  let ai = false;
  let off = false;
  let on = false;
  for (const word of words) {
    if (AI_WORDS.has(word)) ai = true;
    else if (OFF_WORDS.has(word)) off = true;
    else if (ON_WORDS.has(word)) on = true;
    else if (!FILLER_WORDS.has(word)) return undefined;
  }
  if (!ai || off === on) return undefined;
  return off ? 'off' : 'on';
}
