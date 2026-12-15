import { HttpException, HttpStatus, Injectable, Logger } from '@nestjs/common';
import { AgentFilesService } from '../agent-files/agent-files.service';
import { Prisma } from '../generated/prisma/client';
import { cleanText, toE164 } from '../orders/orders.types';
import { PrismaService, TX_OPTIONS } from '../prisma/prisma.service';
import { WhatsAppService } from '../whatsapp/whatsapp.service';
import {
  apiError,
  ChatAgentInput,
  ChatAgentResource,
  DEFAULT_MODEL,
  DEFAULT_PROVIDER,
  DEFAULT_STATUS,
  DEFAULT_SYSTEM_PROMPT,
  DEFAULT_TEMPERATURE,
  liveStateSelect,
  normalizeIds,
  normalizeNullable,
  PHONE_NUMBER_REQUIRED,
  resourceInclude,
  toLiveState,
  toResource,
} from './chat-agents.types';

type Tx = Prisma.TransactionClient;

// TX_OPTIONS: Prisma's defaults (2s to get a connection, 5s for the whole
// transaction) were hit on 2026-11-18: an agent save is a dozen sequential
// trips to the database, and overlapping saves of one agent queued on its row
// lock with their 5s already running, so Prisma threw the work away.
// A save that lost a deadlock (P2034) is safe to run again: the database
// rolled it back whole.
const TX_ATTEMPTS = 3;

// The chat-agent rules of the Go server's internal/chatagents/repository.go:
// a per-account agent limit, a number owned by the caller and held by at most
// one agent, giving an agent a number takes it live, and an active agent
// always has a number.
@Injectable()
export class ChatAgentsService {
  private readonly logger = new Logger(ChatAgentsService.name);
  // The save running (or queued last) per agent. The dashboard autosaves while
  // the owner types, so saves of one agent overlap; run them one after another
  // here instead of letting each hold a pool connection while it waits on the
  // agent's row lock. That waiting is what expired transactions, deadlocked
  // the join-table rewrites and starved the pool for everyone else.
  private readonly saving = new Map<string, Promise<unknown>>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly files: AgentFilesService,
    private readonly whatsapp: WhatsAppService,
  ) {}

  async list(userId: string, page: number, limit: number) {
    const [total, rows] = await Promise.all([
      this.prisma.chatAgent.count({ where: { userId } }),
      this.prisma.chatAgent.findMany({
        where: { userId },
        include: resourceInclude,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    return { total, agents: rows.map(toResource) };
  }

  async liveStates(userId: string) {
    const rows = await this.prisma.chatAgent.findMany({
      where: { userId },
      select: liveStateSelect,
    });
    return rows.map(toLiveState);
  }

  async get(userId: string, id: string): Promise<ChatAgentResource> {
    const row = await this.prisma.chatAgent.findFirst({
      where: { id, userId },
      include: resourceInclude,
    });
    if (!row) throw notFound();
    return toResource(row);
  }

  async create(
    userId: string,
    req: ChatAgentInput,
  ): Promise<ChatAgentResource> {
    const a = req.agent!;
    const notifyPhone = await this.checkedAlertNumber(
      userId,
      req.order?.order_notify_phone ?? '',
      normalizeNullable(a.phone_number_id),
    );
    const humanPhone = await this.checkedAlertNumber(
      userId,
      req.human_intervention?.human_intervention_phone ?? '',
      normalizeNullable(a.phone_number_id),
      HUMAN_ALERTS,
    );
    return this.run('failed to create chat agent', async (tx) => {
      const name = a.name!.trim();
      const phoneNumberId = normalizeNullable(a.phone_number_id);
      // An agent created with a number starts live unless the request says
      // otherwise: connecting a number is the activation.
      const status = a.status || (phoneNumberId ? 'active' : DEFAULT_STATUS);
      await ensureNameFree(tx, userId, name);
      await ensurePhoneNumberFree(tx, userId, phoneNumberId);
      const knowledgeBaseIds = await ownedKnowledgeBaseIds(
        tx,
        userId,
        req.knowledge_base?.knowledge_base_ids,
      );
      const toolIds = await ownedToolIds(tx, userId, req.tools?.tool_ids);

      const row = await tx.chatAgent.create({
        data: {
          userId,
          agentName: name,
          phoneNumberId,
          status,
          modelProvider: DEFAULT_PROVIDER,
          modelName: DEFAULT_MODEL,
          temperature: req.model?.temperature ?? DEFAULT_TEMPERATURE,
          systemPrompt:
            req.prompt?.system_prompt?.trim() || DEFAULT_SYSTEM_PROMPT,
          orderEnabled:
            (await includesTakeOrder(tx, toolIds)) ||
            (req.order?.order_enabled ?? false),
          orderInstructions: cleanText(req.order?.order_instructions ?? ''),
          orderNotifyPhone: notifyPhone,
          voiceMessagesEnabled: req.media?.voice_messages_enabled ?? true,
          imagesEnabled: req.media?.images_enabled ?? true,
          websiteEnabled: req.website?.website_enabled ?? false,
          websiteUrl: req.website?.website_url?.trim() ?? '',
          filesEnabled: req.files?.files_enabled ?? true,
          shortReplies: req.behavior?.short_replies ?? true,
          agentRules: cleanText(req.behavior?.agent_rules ?? ''),
          aiOffOnRequest: req.behavior?.ai_off_on_request ?? false,
          humanInterventionDescription: cleanText(
            req.human_intervention?.human_intervention_description ?? '',
          ),
          humanInterventionEnabled:
            req.human_intervention?.human_intervention_enabled ?? false,
          humanInterventionPhone: humanPhone,
          humanInterventionPauseAi:
            req.human_intervention?.human_intervention_pause_ai ?? true,
          knowledgeBases: { create: knowledgeBaseRows(knowledgeBaseIds) },
          tools: { create: attachmentRows(toolIds) },
        },
        include: resourceInclude,
      });
      return toResource(row);
    });
  }

  async update(
    userId: string,
    id: string,
    input: ChatAgentInput,
  ): Promise<ChatAgentResource> {
    // Checked before the save is queued: asking WhatsApp takes a moment, and
    // the agent's other saves shouldn't wait on it.
    const req = await this.withCheckedHumanNumber(
      userId,
      id,
      await this.withCheckedAlertNumber(userId, id, input),
    );
    const previous = this.saving.get(id) ?? Promise.resolve();
    const next = previous
      .catch(() => undefined)
      .then(() => this.save(userId, id, req));
    this.saving.set(id, next);
    void next
      .catch(() => undefined)
      .finally(() => {
        if (this.saving.get(id) === next) this.saving.delete(id);
      });
    return next;
  }

  private save(
    userId: string,
    id: string,
    req: ChatAgentInput,
  ): Promise<ChatAgentResource> {
    return this.run('failed to update chat agent', async (tx) => {
      const locked = await tx.$queryRaw<{ id: string }[]>`
        SELECT id FROM chat_agents WHERE id = ${id} AND user_id = ${userId} FOR UPDATE`;
      if (locked.length === 0) throw notFound();
      // With its attachments, so unchanged lists need no further trips.
      const current = await tx.chatAgent.findUniqueOrThrow({
        where: { id },
        include: resourceInclude,
      });

      const data: Prisma.ChatAgentUncheckedUpdateInput = {};
      const { agent: a, model: m } = req;

      // Check the state the agent ends up in, not just the fields sent: this
      // catches both activating an agent without a number and taking the
      // number away from an active one.
      let nextStatus = a?.status ?? current.status;
      let nextPhoneNumberId = current.phoneNumberId;
      if (a?.phone_number_id !== undefined) {
        nextPhoneNumberId = normalizeNullable(a.phone_number_id);
        // Giving the agent a number it didn't have takes it live; a status
        // sent in the same request still wins.
        if (
          !a.status &&
          nextPhoneNumberId &&
          nextPhoneNumberId !== current.phoneNumberId
        ) {
          nextStatus = 'active';
        }
      }
      if (nextStatus === 'active' && !nextPhoneNumberId) {
        throw apiError(HttpStatus.CONFLICT, PHONE_NUMBER_REQUIRED);
      }

      // The dashboard sends every field with every save; only what changed
      // needs checking or writing.
      if (a?.name !== undefined && a.name.trim() !== current.agentName) {
        data.agentName = a.name.trim();
        await ensureNameFree(tx, userId, data.agentName, id);
      }
      if (
        a?.phone_number_id !== undefined &&
        nextPhoneNumberId !== current.phoneNumberId
      ) {
        await ensurePhoneNumberFree(tx, userId, nextPhoneNumberId, id);
        data.phoneNumberId = nextPhoneNumberId;
      }
      if (nextStatus !== current.status) data.status = nextStatus;
      if (m?.provider !== undefined || m?.name !== undefined) {
        data.modelProvider = DEFAULT_PROVIDER;
        data.modelName = DEFAULT_MODEL;
      }
      if (m?.temperature !== undefined) data.temperature = m.temperature;
      if (req.prompt?.system_prompt !== undefined) {
        data.systemPrompt = req.prompt.system_prompt.trim();
      }
      if (req.order?.order_enabled !== undefined) {
        data.orderEnabled = req.order.order_enabled;
      }
      if (req.order?.order_instructions !== undefined) {
        data.orderInstructions = cleanText(req.order.order_instructions);
      }
      if (req.order?.order_notify_phone !== undefined) {
        data.orderNotifyPhone = req.order.order_notify_phone.trim();
      }
      if (req.media?.voice_messages_enabled !== undefined) {
        data.voiceMessagesEnabled = req.media.voice_messages_enabled;
      }
      if (req.media?.images_enabled !== undefined) {
        data.imagesEnabled = req.media.images_enabled;
      }
      if (req.website?.website_enabled !== undefined) {
        data.websiteEnabled = req.website.website_enabled;
      }
      if (req.website?.website_url !== undefined) {
        data.websiteUrl = req.website.website_url.trim();
      }
      if (req.files?.files_enabled !== undefined) {
        data.filesEnabled = req.files.files_enabled;
      }
      if (req.behavior?.short_replies !== undefined) {
        data.shortReplies = req.behavior.short_replies;
      }
      if (req.behavior?.agent_rules !== undefined) {
        data.agentRules = cleanText(req.behavior.agent_rules);
      }
      if (req.behavior?.ai_off_on_request !== undefined) {
        data.aiOffOnRequest = req.behavior.ai_off_on_request;
      }
      const human = req.human_intervention;
      if (human?.human_intervention_enabled !== undefined) {
        data.humanInterventionEnabled = human.human_intervention_enabled;
      }
      if (human?.human_intervention_description !== undefined) {
        data.humanInterventionDescription = cleanText(
          human.human_intervention_description,
        );
      }
      if (human?.human_intervention_phone !== undefined) {
        data.humanInterventionPhone = human.human_intervention_phone.trim();
      }
      if (human?.human_intervention_pause_ai !== undefined) {
        data.humanInterventionPauseAi = human.human_intervention_pause_ai;
      }
      // An id list replaces the attached set wholesale; leaving it out keeps
      // the set as it is.
      const kbIds = req.knowledge_base?.knowledge_base_ids;
      if (
        kbIds !== undefined &&
        !sameIds(
          normalizeIds(kbIds),
          current.knowledgeBases.map((row) => row.knowledgeBaseId),
        )
      ) {
        const owned = await ownedKnowledgeBaseIds(tx, userId, kbIds);
        data.knowledgeBases = {
          deleteMany: {},
          create: knowledgeBaseRows(owned),
        };
      }
      const attached = current.tools.map((row) => row.toolId);
      if (
        req.tools?.tool_ids !== undefined &&
        !sameIds(normalizeIds(req.tools.tool_ids), attached)
      ) {
        const toolIds = await ownedToolIds(tx, userId, req.tools.tool_ids);
        data.tools = { deleteMany: {}, create: attachmentRows(toolIds) };
        // Attaching Take Order is taking orders. It used to need the toggle as
        // well, and 8 of 13 owners who attached it missed that: their agents
        // told customers ordering wasn't available. Wins over an order_enabled
        // in the same request, which the dashboard sends with every save.
        const added = toolIds.filter((toolId) => !attached.includes(toolId));
        if (await includesTakeOrder(tx, added)) data.orderEnabled = true;
      }

      // Always written, so updated_at moves even when only the attachment
      // lists were sent.
      data.updatedAt = new Date();
      const row = await tx.chatAgent.update({
        where: { id },
        data,
        include: resourceInclude,
      });
      return toResource(row);
    });
  }

  // The request with a new order-alert number replaced by its checked E.164
  // form. Clearing it ('') and resending the stored value need no check.
  private async withCheckedAlertNumber(
    userId: string,
    id: string,
    req: ChatAgentInput,
  ): Promise<ChatAgentInput> {
    const raw = req.order?.order_notify_phone?.trim();
    if (!raw) return req;
    const current = await this.prisma.chatAgent.findFirst({
      where: { id, userId },
      select: { orderNotifyPhone: true, phoneNumberId: true },
    });
    if (!current) throw notFound();
    if (raw === current.orderNotifyPhone) return req;
    const phoneNumberId =
      req.agent?.phone_number_id !== undefined
        ? normalizeNullable(req.agent.phone_number_id)
        : current.phoneNumberId;
    const phone = await this.checkedAlertNumber(userId, raw, phoneNumberId);
    return { ...req, order: { ...req.order, order_notify_phone: phone } };
  }

  // The same for the human-intervention number: checked with WhatsApp before
  // it's stored, unless it's cleared or the stored value is sent back.
  private async withCheckedHumanNumber(
    userId: string,
    id: string,
    req: ChatAgentInput,
  ): Promise<ChatAgentInput> {
    const raw = req.human_intervention?.human_intervention_phone?.trim();
    if (!raw) return req;
    const current = await this.prisma.chatAgent.findFirst({
      where: { id, userId },
      select: { humanInterventionPhone: true, phoneNumberId: true },
    });
    if (!current) throw notFound();
    if (raw === current.humanInterventionPhone) return req;
    const phoneNumberId =
      req.agent?.phone_number_id !== undefined
        ? normalizeNullable(req.agent.phone_number_id)
        : current.phoneNumberId;
    const phone = await this.checkedAlertNumber(
      userId,
      raw,
      phoneNumberId,
      HUMAN_ALERTS,
    );
    return {
      ...req,
      human_intervention: {
        ...req.human_intervention,
        human_intervention_phone: phone,
      },
    };
  }

  // An order-alert number as it is stored: '' for none, otherwise E.164 once
  // WhatsApp has said the number has an account. Alerts are sent from the
  // agent's own number, so that number asks, and a number typed without a
  // country code takes its code. Anything else is refused, not stored.
  private async checkedAlertNumber(
    userId: string,
    raw: string,
    phoneNumberId: string | null,
    alerts = 'order alerts',
  ): Promise<string> {
    const value = raw.trim();
    if (!value) return '';
    if (!phoneNumberId) {
      throw apiError(
        HttpStatus.CONFLICT,
        `Link a WhatsApp number to this agent first: ${alerts} are sent from it.`,
      );
    }
    const own = await this.prisma.phoneNumber.findFirst({
      where: { id: phoneNumberId, userId },
      select: { phoneNumber: true },
    });
    const phone = toE164(value, own?.phoneNumber);
    if (!phone) {
      throw apiError(
        HttpStatus.BAD_REQUEST,
        "That isn't a valid phone number. Use digits with the country code, like +8801712345678.",
      );
    }
    if (!(await this.whatsapp.isOnWhatsApp(userId, phoneNumberId, phone))) {
      throw apiError(
        HttpStatus.BAD_REQUEST,
        `${phone} isn't on WhatsApp, so it can't get ${alerts}. Check the number and try again.`,
      );
    }
    return phone;
  }

  async remove(userId: string, id: string) {
    const { count } = await this.prisma.chatAgent.deleteMany({
      where: { id, userId },
    });
    if (count === 0) throw notFound();
    await this.files.removeForAgent(id);
  }

  // Runs fn in a transaction and turns anything that isn't already an API
  // error into one: unique-index races into 409, the rest into a logged 500.
  private async run<T>(
    fallback: string,
    fn: (tx: Tx) => Promise<T>,
  ): Promise<T> {
    try {
      for (let attempt = 1; ; attempt++) {
        try {
          return await this.prisma.$transaction(fn, TX_OPTIONS);
        } catch (err) {
          const deadlocked =
            err instanceof Prisma.PrismaClientKnownRequestError &&
            err.code === 'P2034';
          if (!deadlocked || attempt >= TX_ATTEMPTS) throw err;
          await new Promise((r) => setTimeout(r, 100 * attempt));
        }
      }
    } catch (err) {
      if (err instanceof HttpException) throw err;
      if (
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const detail = `${err.message} ${JSON.stringify(err.meta ?? {})}`;
        throw detail.includes('phone_number') ? phoneTaken() : nameTaken();
      }
      this.logger.error(`${fallback}: ${(err as Error).message}`);
      throw apiError(HttpStatus.INTERNAL_SERVER_ERROR, fallback);
    }
  }
}

// Same ids in the same order: the order is the attachment order shown.
function sameIds(a: string[], b: string[]) {
  return a.length === b.length && a.every((id, i) => id === b[i]);
}

// The checks below run inside the transaction so the API can name the
// problem; the unique indexes are still what guarantees it under a race.

async function ensureNameFree(
  tx: Tx,
  userId: string,
  name: string,
  selfId = '',
) {
  const taken = await tx.chatAgent.findFirst({
    where: { userId, agentName: name, NOT: { id: selfId } },
    select: { id: true },
  });
  if (taken) throw nameTaken();
}

// A number must belong to the caller (the foreign key alone would accept an
// id from another account) and can serve only one chat agent.
async function ensurePhoneNumberFree(
  tx: Tx,
  userId: string,
  phoneNumberId: string | null,
  selfId = '',
) {
  if (!phoneNumberId) return;
  const owned = await tx.phoneNumber.findFirst({
    where: { id: phoneNumberId, userId },
    select: { id: true },
  });
  if (!owned) throw apiError(HttpStatus.NOT_FOUND, 'phone number not found');
  const holder = await tx.chatAgent.findFirst({
    where: { phoneNumberId, NOT: { id: selfId } },
    select: { id: true },
  });
  if (holder) throw phoneTaken();
}

// The requested knowledge base ids, checked to all belong to the caller: the
// foreign key alone would accept another account's knowledge base. One that
// isn't theirs reads the same as one that doesn't exist.
async function ownedKnowledgeBaseIds(
  tx: Tx,
  userId: string,
  ids: string[] | undefined,
) {
  const wanted = normalizeIds(ids);
  if (!wanted.length) return wanted;
  const owned = await tx.knowledgeBase.count({
    where: { id: { in: wanted }, userId },
  });
  if (owned !== wanted.length) {
    throw apiError(HttpStatus.NOT_FOUND, 'knowledge base not found');
  }
  return wanted;
}

// The requested tool ids, checked to all belong to the caller: the foreign
// key alone would accept another account's tool. One that isn't theirs reads
// the same as one that doesn't exist.
async function ownedToolIds(tx: Tx, userId: string, ids: string[] | undefined) {
  const wanted = normalizeIds(ids);
  if (!wanted.length) return wanted;
  const owned = await tx.tool.count({ where: { id: { in: wanted }, userId } });
  if (owned !== wanted.length) {
    throw apiError(HttpStatus.NOT_FOUND, 'tool not found');
  }
  return wanted;
}

// Whether these tool ids include the built-in Take Order.
async function includesTakeOrder(tx: Tx, toolIds: string[]) {
  if (!toolIds.length) return false;
  const count = await tx.tool.count({
    where: { id: { in: toolIds }, type: 'order' },
  });
  return count > 0;
}

// Join rows a millisecond apart, so the attachment order is the order sent.
function attachmentRows(toolIds: string[]) {
  const start = Date.now();
  return toolIds.map((toolId, i) => ({
    toolId,
    createdAt: new Date(start + i),
  }));
}

function knowledgeBaseRows(knowledgeBaseIds: string[]) {
  const start = Date.now();
  return knowledgeBaseIds.map((knowledgeBaseId, i) => ({
    knowledgeBaseId,
    createdAt: new Date(start + i),
  }));
}

// What the human-intervention number gets, in the check's error messages.
const HUMAN_ALERTS = 'human intervention alerts';

function notFound() {
  return apiError(HttpStatus.NOT_FOUND, 'chat agent not found');
}

function nameTaken() {
  return apiError(
    HttpStatus.CONFLICT,
    'a chat agent with this name already exists',
  );
}

function phoneTaken() {
  return apiError(
    HttpStatus.CONFLICT,
    'phone number is already assigned to another chat agent',
  );
}
