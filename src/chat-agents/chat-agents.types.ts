import { HttpException, HttpStatus } from '@nestjs/common';
import type { ChatAgent, Prisma } from '../generated/prisma/client';
import { cleanText } from '../orders/orders.types';

// Wire types and validation for /v1/chat-agents, ported from the Go server's
// internal/chatagents/types.go so both servers accept and answer the same.

// DEFAULT_PROVIDER and DEFAULT_MODEL are not just defaults: they are the only
// model a chat agent may use. Temperature is still stored and returned for
// the contract, but this model takes none, so it no longer changes a reply.
export const DEFAULT_STATUS = 'inactive';
export const DEFAULT_PROVIDER = 'openai';
export const DEFAULT_MODEL = 'gpt-6-luna';
// The one exception, set only by hand in the database: an agent whose
// model_name starts with GEMINI_MODEL_PREFIX replies with that Gemini model
// (model_provider stays as it is: its check constraint allows only openai and
// anthropic). The API still refuses any model but the default, and the
// dashboard never sends one, so a save never undoes it.
export const GEMINI_MODEL_PREFIX = 'gemini-';
export const DEFAULT_GEMINI_MODEL = 'gemini-3.8-flash';
export const DEFAULT_TEMPERATURE = 0.3;
export const DEFAULT_SYSTEM_PROMPT =
  'You are a helpful, friendly WhatsApp chat assistant.';

// The prompt is resent with every reply, so its length is capped (Go
// MaxSystemPromptChars). Counted in code points after trimming, as stored.
export const MAX_SYSTEM_PROMPT_CHARS = 9000;
// Sent with every reply too, while ordering is on.
export const MAX_ORDER_INSTRUCTIONS_CHARS = 4000;
// Agent Rules, the owner's own rules: sent with every reply too.
export const MAX_AGENT_RULES_CHARS = 4000;
// A website address is stored as typed: the dashboard saves while the owner is
// still typing it, so only its length is checked here, and an address that
// doesn't parse simply gives the agent no website to read.
export const MAX_WEBSITE_URL_CHARS = 500;
// The number told about orders. Unlike the fields above it is checked before it
// is stored: it must make a phone number (E.164, a missing country code taken
// from the agent's own number) that WhatsApp says has an account.
export const MAX_ORDER_NOTIFY_PHONE_CHARS = 40;
// Human intervention: when to bring a person in (sent with every reply while
// it's on) and the number told. Stored as typed, like the order-alert number.
export const MAX_HUMAN_INTERVENTION_DESCRIPTION_CHARS = 1000;
export const MAX_HUMAN_INTERVENTION_PHONE_CHARS = 40;

// The built-in Take Order tool (tools.key).
const ORDER_TOOL_KEY = 'take_order';

export const PHONE_NUMBER_REQUIRED =
  'assign a phone number before activating the chat agent';

// A request body after parsing. A field that was omitted is undefined; only
// agent.phone_number_id can be null, which clears the number.
export type ChatAgentInput = {
  agent?: { name?: string; phone_number_id?: string | null; status?: string };
  model?: { provider?: string; name?: string; temperature?: number };
  prompt?: { system_prompt?: string };
  knowledge_base?: { knowledge_base_ids?: string[] };
  tools?: { tool_ids?: string[] };
  order?: {
    order_enabled?: boolean;
    order_instructions?: string;
    order_notify_phone?: string;
  };
  media?: { voice_messages_enabled?: boolean; images_enabled?: boolean };
  website?: { website_enabled?: boolean; website_url?: string };
  files?: { files_enabled?: boolean };
  behavior?: {
    short_replies?: boolean;
    agent_rules?: string;
    ai_off_on_request?: boolean;
  };
  human_intervention?: {
    human_intervention_enabled?: boolean;
    human_intervention_description?: string;
    human_intervention_phone?: string;
    human_intervention_pause_ai?: boolean;
  };
};

// One chat agent as the API returns it (ChatAgentResource in the contract).
export type ChatAgentResource = {
  id: string;
  created_at: string;
  updated_at: string;
  agent: { name: string; phone_number_id: string | null; status: string };
  model: { provider: string; name: string; temperature: number };
  prompt: { system_prompt: string };
  knowledge_base: { knowledge_base_ids: string[] };
  tools: { tool_ids: string[] };
  // orders_on is read-only: the toggle is on and Take Order is attached.
  order: {
    order_enabled: boolean;
    order_instructions: string;
    // Optional WhatsApp number told about every order placed or changed, as
    // typed; '' = no one.
    order_notify_phone: string;
    orders_on: boolean;
  };
  // Whether the agent answers voice messages and reads the photos it's sent.
  media: { voice_messages_enabled: boolean; images_enabled: boolean };
  // The owner's website, which the agent reads while it replies when on.
  website: { website_enabled: boolean; website_url: string };
  // Whether the agent sends the owner's uploaded images and files.
  files: { files_enabled: boolean };
  // Agent Rules. short_replies = a line or two, like a person texting; off,
  // as long as it judges best. agent_rules: the owner's own rules, sent right
  // after their prompt; '' = none. ai_off_on_request: a customer can ask in
  // the chat for the AI to stop, and the owner can type "AI off" / "AI on" from
  // the phone, each for that conversation only; off by default.
  behavior: {
    short_replies: boolean;
    agent_rules: string;
    ai_off_on_request: boolean;
  };
  // When the agent should bring a person in, and the WhatsApp number it tells
  // (from its own number; optional, '' = none). On while enabled and the
  // description is filled in.
  human_intervention: {
    human_intervention_enabled: boolean;
    human_intervention_description: string;
    human_intervention_phone: string;
    // After a sent alert, turn the AI off for that customer.
    human_intervention_pause_ai: boolean;
  };
};

// What a resource needs beyond the row: attached tools and knowledge bases, in
// the order they were attached.
export const resourceInclude = {
  knowledgeBases: {
    select: { knowledgeBaseId: true },
    orderBy: [{ createdAt: 'asc' }, { knowledgeBaseId: 'asc' }],
  },
  tools: {
    select: { toolId: true, tool: { select: { key: true } } },
    orderBy: [{ createdAt: 'asc' }, { toolId: 'asc' }],
  },
} satisfies Prisma.ChatAgentInclude;

export function toResource(
  row: ChatAgent & {
    knowledgeBases: { knowledgeBaseId: string }[];
    tools: { toolId: string; tool: { key: string | null } }[];
  },
): ChatAgentResource {
  return {
    id: row.id,
    created_at: row.createdAt.toISOString(),
    updated_at: row.updatedAt.toISOString(),
    agent: {
      name: row.agentName,
      phone_number_id: row.phoneNumberId,
      status: row.status,
    },
    model: {
      provider: row.modelProvider,
      name: row.modelName,
      temperature: row.temperature,
    },
    prompt: { system_prompt: row.systemPrompt },
    knowledge_base: {
      knowledge_base_ids: row.knowledgeBases.map((k) => k.knowledgeBaseId),
    },
    tools: { tool_ids: row.tools.map((t) => t.toolId) },
    order: {
      order_enabled: row.orderEnabled,
      order_instructions: row.orderInstructions,
      order_notify_phone: row.orderNotifyPhone,
      orders_on:
        row.orderEnabled &&
        row.tools.some((t) => t.tool.key === ORDER_TOOL_KEY),
    },
    media: {
      voice_messages_enabled: row.voiceMessagesEnabled,
      images_enabled: row.imagesEnabled,
    },
    website: {
      website_enabled: row.websiteEnabled,
      website_url: row.websiteUrl,
    },
    files: { files_enabled: row.filesEnabled },
    behavior: {
      short_replies: row.shortReplies,
      agent_rules: row.agentRules,
      // A row read before the column existed has none, which means off.
      ai_off_on_request: row.aiOffOnRequest === true,
    },
    human_intervention: {
      human_intervention_enabled: row.humanInterventionEnabled,
      human_intervention_description: row.humanInterventionDescription,
      human_intervention_phone: row.humanInterventionPhone,
      human_intervention_pause_ai: row.humanInterventionPauseAi,
    },
  };
}

export const liveStateSelect = {
  id: true,
  status: true,
} satisfies Prisma.ChatAgentSelect;

// What the dashboard re-reads about an agent while it's on screen, without the
// prompt and everything else it already has.
export function toLiveState(row: Pick<ChatAgent, 'id' | 'status'>) {
  return { id: row.id, status: row.status };
}

// An error in the { success, message } envelope the dashboard reads. code is
// a machine-readable reason, such as "phone_number_taken".
export function apiError(status: HttpStatus, message: string, code?: string) {
  return new HttpException(
    { success: false, message, ...(code ? { data: { code } } : {}) },
    status,
  );
}

// Which fields each section takes and their JSON types. Unknown fields are
// refused, like the Go decoder's DisallowUnknownFields.
const SECTIONS: Record<
  string,
  Record<string, 'string' | 'number' | 'boolean' | 'ids'>
> = {
  agent: { name: 'string', phone_number_id: 'string', status: 'string' },
  model: { provider: 'string', name: 'string', temperature: 'number' },
  prompt: { system_prompt: 'string' },
  knowledge_base: { knowledge_base_ids: 'ids' },
  tools: { tool_ids: 'ids' },
  order: {
    order_enabled: 'boolean',
    order_instructions: 'string',
    order_notify_phone: 'string',
  },
  media: { voice_messages_enabled: 'boolean', images_enabled: 'boolean' },
  website: { website_enabled: 'boolean', website_url: 'string' },
  files: { files_enabled: 'boolean' },
  behavior: {
    short_replies: 'boolean',
    agent_rules: 'string',
    ai_off_on_request: 'boolean',
  },
  human_intervention: {
    human_intervention_enabled: 'boolean',
    human_intervention_description: 'string',
    human_intervention_phone: 'string',
    human_intervention_pause_ai: 'boolean',
  },
  // Removed settings. Still accepted and ignored, so a dashboard page opened
  // while they existed can keep saving the agent.
  handover: { handover_enabled: 'boolean' },
  appointment: {
    appointments_enabled: 'boolean',
    appointment_instructions: 'string',
  },
};

export function parseInput(body: unknown): ChatAgentInput {
  const invalid = (reason: string) =>
    apiError(HttpStatus.BAD_REQUEST, `Invalid request body: ${reason}`);
  if (!isObject(body)) throw invalid('expected a JSON object');

  const input: Record<string, Record<string, unknown>> = {};
  for (const [section, value] of Object.entries(body)) {
    const fields = SECTIONS[section];
    if (!fields) throw invalid(`unknown field "${section}"`);
    if (value === null) continue;
    if (!isObject(value)) throw invalid(`${section} must be an object`);

    const parsed: Record<string, unknown> = {};
    for (const [field, raw] of Object.entries(value)) {
      const type = fields[field];
      if (!type) throw invalid(`unknown field "${section}.${field}"`);
      if (raw === null) {
        // null clears the phone number; anywhere else it means "not sent".
        if (field === 'phone_number_id') parsed[field] = null;
        continue;
      }
      const ok =
        type === 'ids'
          ? Array.isArray(raw) && raw.every((id) => typeof id === 'string')
          : typeof raw === type;
      if (!ok) {
        const expected = type === 'ids' ? 'an array of strings' : `a ${type}`;
        throw invalid(`${section}.${field} must be ${expected}`);
      }
      parsed[field] = raw;
    }
    input[section] = parsed;
  }
  return input;
}

export function validateCreate(req: ChatAgentInput): void {
  const a = req.agent;
  if (!a || !a.name?.trim()) throw badRequest('agent.name is required');
  validateStatus(a.status);
  if (
    (a.status || DEFAULT_STATUS) === 'active' &&
    !normalizeNullable(a.phone_number_id)
  ) {
    throw badRequest(PHONE_NUMBER_REQUIRED);
  }
  if (req.model) validateModel(req.model);
  const system = req.prompt?.system_prompt;
  if (system && !system.trim()) {
    throw badRequest('prompt.system_prompt cannot be empty');
  }
  validatePromptLength(system);
  validateOrderInstructions(req.order?.order_instructions);
  validateAgentRules(req.behavior?.agent_rules);
  validateOrderNotifyPhone(req.order?.order_notify_phone);
  validateWebsiteUrl(req.website?.website_url);
  validateHumanIntervention(req.human_intervention);
}

export function validateUpdate(req: ChatAgentInput): void {
  const { agent: a, model: m } = req;
  const hasChanges =
    (a &&
      (a.name !== undefined ||
        a.phone_number_id !== undefined ||
        a.status !== undefined)) ||
    (m &&
      (m.provider !== undefined ||
        m.name !== undefined ||
        m.temperature !== undefined)) ||
    req.prompt?.system_prompt !== undefined ||
    req.knowledge_base?.knowledge_base_ids !== undefined ||
    req.tools?.tool_ids !== undefined ||
    req.order?.order_enabled !== undefined ||
    req.order?.order_instructions !== undefined ||
    req.order?.order_notify_phone !== undefined ||
    req.media?.voice_messages_enabled !== undefined ||
    req.media?.images_enabled !== undefined ||
    req.website?.website_enabled !== undefined ||
    req.website?.website_url !== undefined ||
    req.files?.files_enabled !== undefined ||
    req.behavior?.short_replies !== undefined ||
    req.behavior?.agent_rules !== undefined ||
    req.behavior?.ai_off_on_request !== undefined ||
    req.human_intervention?.human_intervention_enabled !== undefined ||
    req.human_intervention?.human_intervention_description !== undefined ||
    req.human_intervention?.human_intervention_phone !== undefined ||
    req.human_intervention?.human_intervention_pause_ai !== undefined;
  if (!hasChanges) throw badRequest('at least one setting is required');

  if (a?.name !== undefined && !a.name.trim()) {
    throw badRequest('agent.name cannot be empty');
  }
  validateStatus(a?.status);
  if (m) validateModel(m);
  // Unlike create, where "" means "use the default", an update can't blank it.
  const system = req.prompt?.system_prompt;
  if (system !== undefined && !system.trim()) {
    throw badRequest('prompt.system_prompt cannot be empty');
  }
  validatePromptLength(system);
  validateOrderInstructions(req.order?.order_instructions);
  validateAgentRules(req.behavior?.agent_rules);
  validateOrderNotifyPhone(req.order?.order_notify_phone);
  validateWebsiteUrl(req.website?.website_url);
  validateHumanIntervention(req.human_intervention);
}

function validateOrderNotifyPhone(phone: string | undefined) {
  if (phone && [...phone.trim()].length > MAX_ORDER_NOTIFY_PHONE_CHARS) {
    throw badRequest(
      `order.order_notify_phone must be at most ${MAX_ORDER_NOTIFY_PHONE_CHARS} characters`,
    );
  }
}

function validateHumanIntervention(
  section: ChatAgentInput['human_intervention'],
) {
  const description = section?.human_intervention_description;
  if (
    description &&
    [...description.trim()].length > MAX_HUMAN_INTERVENTION_DESCRIPTION_CHARS
  ) {
    throw badRequest(
      `human_intervention.human_intervention_description must be at most ${MAX_HUMAN_INTERVENTION_DESCRIPTION_CHARS} characters`,
    );
  }
  const phone = section?.human_intervention_phone;
  if (phone && [...phone.trim()].length > MAX_HUMAN_INTERVENTION_PHONE_CHARS) {
    throw badRequest(
      `human_intervention.human_intervention_phone must be at most ${MAX_HUMAN_INTERVENTION_PHONE_CHARS} characters`,
    );
  }
}

function validateWebsiteUrl(url: string | undefined) {
  if (url && [...url.trim()].length > MAX_WEBSITE_URL_CHARS) {
    throw badRequest(
      `website.website_url must be at most ${MAX_WEBSITE_URL_CHARS} characters`,
    );
  }
}

function validatePromptLength(system: string | undefined) {
  if (system && [...system.trim()].length > MAX_SYSTEM_PROMPT_CHARS) {
    throw badRequest(
      `prompt.system_prompt must be at most ${MAX_SYSTEM_PROMPT_CHARS} characters`,
    );
  }
}

function validateOrderInstructions(instructions: string | undefined) {
  if (
    instructions &&
    [...cleanText(instructions)].length > MAX_ORDER_INSTRUCTIONS_CHARS
  ) {
    throw badRequest(
      `order.order_instructions must be at most ${MAX_ORDER_INSTRUCTIONS_CHARS} characters`,
    );
  }
}

function validateAgentRules(rules: string | undefined) {
  if (rules && [...cleanText(rules)].length > MAX_AGENT_RULES_CHARS) {
    throw badRequest(
      `behavior.agent_rules must be at most ${MAX_AGENT_RULES_CHARS} characters`,
    );
  }
}

function validateStatus(status: string | undefined) {
  if (status && status !== 'active' && status !== 'inactive') {
    throw badRequest('agent.status must be active or inactive');
  }
}

// Only the fixed model is accepted; provider and name may be omitted but
// cannot name anything else.
function validateModel(m: NonNullable<ChatAgentInput['model']>) {
  if (m.provider && m.provider !== DEFAULT_PROVIDER) {
    throw badRequest(`model.provider must be ${DEFAULT_PROVIDER}`);
  }
  if (m.name && m.name.trim() !== DEFAULT_MODEL) {
    throw badRequest(`model.name must be ${DEFAULT_MODEL}`);
  }
  if (
    m.temperature !== undefined &&
    (m.temperature < 0.1 || m.temperature > 1)
  ) {
    throw badRequest('model.temperature must be between 0.1 and 1');
  }
}

// Trimmed id, or null for a missing or blank one.
export function normalizeNullable(value: string | null | undefined) {
  const trimmed = value?.trim();
  return trimmed ? trimmed : null;
}

// Trimmed, de-duplicated ids with blanks dropped.
export function normalizeIds(ids: string[] | undefined): string[] {
  return [...new Set((ids ?? []).map((id) => id.trim()).filter(Boolean))];
}

function badRequest(message: string) {
  return apiError(HttpStatus.BAD_REQUEST, message);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
