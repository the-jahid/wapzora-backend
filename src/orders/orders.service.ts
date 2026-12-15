import { Injectable, Logger } from '@nestjs/common';
import { activity } from '../activity/activity';
import { ensureConversation } from '../chat-conversations/chat-conversations.store';
import { Prisma } from '../generated/prisma/client';
import { PrismaService, TX_OPTIONS } from '../prisma/prisma.service';
import type { FieldError } from '../tools/tools.types';
import { DEFAULT_ORDER_FIELDS, type OrderField } from './order-tool';
import {
  fingerprint,
  MAX_EXPORT_ROWS,
  notFound,
  orderNumberIn,
  ordersCsv,
  parseOrderArgs,
  toResource,
  type NewOrder,
  type OrderCustomField,
  type OrderFilter,
  type OrderItem,
  type OrderUpdate,
} from './orders.types';

// The same order arriving twice from a conversation within this long is one
// order: a redelivered message or a model repeating its call.
const DUPLICATE_WINDOW_MS = 2 * 60_000;

// A chat's order stays open this long while it is still new: another
// create_order in that chat changes it rather than placing a second one. Live,
// a "yes" to a summary of an order already placed, or an address added after
// it, put the same order in twice.
const OPEN_ORDER_WINDOW_MS = 30 * 60_000;

// Photos a customer sent before their order is placed are attached to it
// when they came at most this long before; older ones were about something
// else. At most this many go on one order.
const PHOTO_WINDOW_MS = 24 * 60 * 60_000;
export const MAX_ORDER_PHOTOS = 10;
// A photo is kept after it was resized for the model (smallerPhoto), so it is
// rarely near this; a bigger one isn't kept.
export const MAX_ORDER_PHOTO_BYTES = 8 * 1024 * 1024;
const ORDER_PHOTO_TYPES = [
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
];

const withAgent = {
  agent: { select: { agentName: true } },
  photos: {
    select: { id: true, mimeType: true, sizeBytes: true, createdAt: true },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  },
} satisfies Prisma.OrderInclude;
const withAgentOnly = {
  agent: { select: { agentName: true } },
} satisfies Prisma.OrderInclude;

// A database the order_photos migration hasn't reached yet (the VPS applies
// migrations by hand): orders still read, just without photos, instead of the
// whole Orders page failing.
function photosMissing(err: unknown) {
  return (
    err instanceof Prisma.PrismaClientKnownRequestError &&
    err.code === 'P2021' &&
    err.message.includes('order_photos')
  );
}

// A photo a customer sent in a chat whose agent takes orders.
export type IncomingOrderPhoto = {
  userId: string;
  agentId: string;
  phoneNumberId: string;
  peerJid: string;
  mimeType: string;
  data: Buffer;
};

// Who an order is being placed for, known to the reply path and not the model.
export type OrderContext = {
  userId: string;
  ownerEmail: string;
  agentId: string;
  agentName: string;
  phoneNumberId: string;
  peerJid: string;
  // The sender's number (E.164), when WhatsApp gave one.
  customerPhone?: string;
  peerName?: string;
  // The number the agent answers on, for the country code of a local number.
  agentPhone?: string | null;
};

// What create_order hands back to the model.
export type OrderResult =
  | {
      success: true;
      order_id: string;
      order_number: number;
      // Set when the call changed the chat's open order instead of placing one.
      updated?: true;
      // Set when the chat already had this exact order, so nothing changed.
      already_placed?: true;
    }
  | { success: false; error: string; errors?: FieldError[] };

// Orders belong to one account: every query is scoped to the signed-in user, so
// somebody else's id simply isn't found.
@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(private readonly prisma: PrismaService) {}

  // Places the order an agent's create_order call describes. It never throws:
  // a problem comes back as text the agent can act on.
  async place(
    context: OrderContext,
    args: Record<string, unknown>,
    fields: OrderField[] = DEFAULT_ORDER_FIELDS,
  ): Promise<OrderResult> {
    const { order, errors } = parseOrderArgs(args, context, fields);
    if (!order) {
      return {
        success: false,
        error: `The order was not placed. ${errors.map((e) => e.message).join('; ')}.`,
        errors,
      };
    }
    try {
      // On a customer's first message the thread isn't saved until after the
      // reply, so it may not exist yet.
      const conversationId = await ensureConversation(this.prisma, {
        userId: context.userId,
        phoneNumberId: context.phoneNumberId,
        chatAgentId: context.agentId,
        peerJid: context.peerJid,
        peerPhone: context.customerPhone,
        peerName: context.peerName,
      });
      const { id, orderNumber, created, updated } = await this.store(
        context,
        conversationId,
        order,
      );
      await this.attachPhotos(context, id);
      if (created) {
        activity(
          `order placed: ${context.ownerEmail} - #${orderNumber} by ${context.agentName}`,
        );
      }
      if (updated) {
        activity(
          `order updated: ${context.ownerEmail} - #${orderNumber} by ${context.agentName}`,
        );
        return {
          success: true,
          order_id: id,
          order_number: orderNumber,
          updated: true,
        };
      }
      if (!created) {
        return {
          success: true,
          order_id: id,
          order_number: orderNumber,
          already_placed: true,
        };
      }
      return { success: true, order_id: id, order_number: orderNumber };
    } catch (err) {
      this.logger.error(
        `chat agent ${context.agentId} order failed: ${(err as Error).message}`,
      );
      return {
        success: false,
        error:
          "The order could not be saved. Tell them it wasn't placed and to try again shortly.",
      };
    }
  }

  // The user row is locked first, so two calls at once can't both find no
  // duplicate, and order numbers can't race. An identical order is the one
  // already there; a different one changes the chat's open order, if it has
  // one, and only otherwise is placed.
  private store(
    context: OrderContext,
    conversationId: string,
    order: NewOrder,
  ) {
    const { userId, agentId } = context;
    return this.prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM users WHERE id = ${userId} FOR UPDATE`;

      const recent = await tx.order.findMany({
        where: {
          userId,
          conversationId,
          status: { not: 'cancelled' },
          createdAt: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) },
        },
      });
      const same = recent.find(
        (row) =>
          fingerprint({
            ...row,
            items: row.items as OrderItem[],
            customFields: row.customFields as OrderCustomField[],
          }) === fingerprint(order),
      );
      if (same) {
        return {
          id: same.id,
          orderNumber: same.orderNumber,
          created: false,
          updated: false,
        };
      }

      const open = await tx.order.findFirst({
        where: {
          userId,
          conversationId,
          status: 'new',
          createdAt: { gte: new Date(Date.now() - OPEN_ORDER_WINDOW_MS) },
        },
        orderBy: { createdAt: 'desc' },
      });
      if (open) {
        await tx.order.update({
          where: { id: open.id },
          data: { ...order, agentId, updatedAt: new Date() },
        });
        return {
          id: open.id,
          orderNumber: open.orderNumber,
          created: false,
          updated: true,
        };
      }

      const { lastOrderNumber } = await tx.user.update({
        where: { id: userId },
        data: { lastOrderNumber: { increment: 1 } },
        select: { lastOrderNumber: true },
      });
      const row = await tx.order.create({
        data: {
          ...order,
          userId,
          agentId,
          conversationId,
          orderNumber: lastOrderNumber,
          channel: 'chat',
        },
      });
      return {
        id: row.id,
        orderNumber: row.orderNumber,
        created: true,
        updated: false,
      };
    }, TX_OPTIONS);
  }

  // Keeps a photo the customer sent, and puts it on the chat's open order
  // straight away when there is one (a payment screenshot sent after the
  // order, say). Otherwise it waits for the order this chat places next. It
  // never throws: a photo that can't be kept only costs the order its photo.
  // The kept photo, with the order it went on, if any.
  async keepPhoto(photo: IncomingOrderPhoto): Promise<
    | {
        id: string;
        mimeType: string;
        orderId: string | null;
        orderNumber: number | null;
      }
    | undefined
  > {
    const mimeType = photo.mimeType.split(';')[0].trim().toLowerCase();
    if (!ORDER_PHOTO_TYPES.includes(mimeType)) return undefined;
    if (!photo.data.length || photo.data.length > MAX_ORDER_PHOTO_BYTES) {
      return undefined;
    }
    try {
      const open = await this.prisma.order.findFirst({
        where: {
          userId: photo.userId,
          status: 'new',
          createdAt: { gte: new Date(Date.now() - OPEN_ORDER_WINDOW_MS) },
          conversation: {
            phoneNumberId: photo.phoneNumberId,
            peerJid: photo.peerJid,
          },
        },
        orderBy: { createdAt: 'desc' },
        select: {
          id: true,
          orderNumber: true,
          _count: { select: { photos: true } },
        },
      });
      const linked =
        open && open._count.photos < MAX_ORDER_PHOTOS ? open : null;
      const orderId = linked?.id ?? null;
      const row = await this.prisma.orderPhoto.create({
        select: { id: true },
        data: {
          userId: photo.userId,
          agentId: photo.agentId,
          phoneNumberId: photo.phoneNumberId,
          peerJid: photo.peerJid,
          orderId,
          mimeType,
          sizeBytes: photo.data.length,
          data: new Uint8Array(photo.data),
        },
      });
      // The list re-reads when an order's updated_at moves.
      if (orderId) {
        await this.prisma.order.update({
          where: { id: orderId },
          data: { updatedAt: new Date() },
        });
      }
      return {
        id: row.id,
        mimeType,
        orderId,
        orderNumber: linked?.orderNumber ?? null,
      };
    } catch (err) {
      this.logger.error(
        `chat agent ${photo.agentId} could not keep a photo for orders: ${(err as Error).message}`,
      );
      return undefined;
    }
  }

  // Puts the photos this chat sent lately, that no order has yet, on the
  // order: the newest first, up to what the order has room for.
  private async attachPhotos(context: OrderContext, orderId: string) {
    try {
      const held = await this.prisma.orderPhoto.count({ where: { orderId } });
      const room = MAX_ORDER_PHOTOS - held;
      if (room <= 0) return;
      const waiting = await this.prisma.orderPhoto.findMany({
        where: {
          userId: context.userId,
          phoneNumberId: context.phoneNumberId,
          peerJid: context.peerJid,
          orderId: null,
          createdAt: { gte: new Date(Date.now() - PHOTO_WINDOW_MS) },
        },
        orderBy: { createdAt: 'desc' },
        take: room,
        select: { id: true },
      });
      if (!waiting.length) return;
      await this.prisma.orderPhoto.updateMany({
        where: { id: { in: waiting.map((photo) => photo.id) }, orderId: null },
        data: { orderId },
      });
      await this.prisma.order.update({
        where: { id: orderId },
        data: { updatedAt: new Date() },
      });
    } catch (err) {
      this.logger.error(
        `order ${orderId} could not take its photos: ${(err as Error).message}`,
      );
    }
  }

  // One photo of one of the account's orders, with its bytes.
  async photo(userId: string, orderId: string, photoId: string) {
    const row = await this.prisma.orderPhoto.findFirst({
      where: { id: photoId, orderId, userId },
      select: { mimeType: true, data: true },
    });
    if (!row) throw notFound();
    return { mimeType: row.mimeType, data: Buffer.from(row.data) };
  }

  // One page, newest first. newOrders counts the account's new orders whatever
  // the filter, for the badge on the tab.
  async list(userId: string, filter: OrderFilter, page: number, limit: number) {
    const where = whereFor(userId, filter);
    const [total, newOrders, rows] = await Promise.all([
      this.prisma.order.count({ where }),
      this.prisma.order.count({ where: { userId, status: 'new' } }),
      this.prisma.order
        .findMany({
          where,
          include: withAgent,
          orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
          skip: (page - 1) * limit,
          take: limit,
        })
        .catch((err: unknown) => {
          if (!photosMissing(err)) throw err;
          return this.prisma.order.findMany({
            where,
            include: withAgentOnly,
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
            skip: (page - 1) * limit,
            take: limit,
          });
        }),
    ]);
    return { total, newOrders, orders: rows.map(toResource) };
  }

  // What a page that re-reads its orders on a timer asks first. version
  // changes whenever any listing of the account's orders would: an order
  // placed, changed or deleted. newOrders is the count for the badge, which
  // used to cost a read of the list.
  async version(userId: string) {
    const [row] = await this.prisma.$queryRaw<
      { total: number; new_orders: number; latest: string }[]
    >`SELECT count(*)::int AS total,
        (count(*) FILTER (WHERE status = 'new'))::int AS new_orders,
        coalesce((extract(epoch FROM max(updated_at)) * 1000000)::bigint, 0)::text AS latest
      FROM orders WHERE user_id = ${userId}`;
    return {
      version: `${row.total}:${row.latest}`,
      newOrders: row.new_orders,
    };
  }

  async get(userId: string, id: string) {
    const row = await this.prisma.order
      .findFirst({ where: { id, userId }, include: withAgent })
      .catch((err: unknown) => {
        if (!photosMissing(err)) throw err;
        return this.prisma.order.findFirst({
          where: { id, userId },
          include: withAgentOnly,
        });
      });
    if (!row) throw notFound();
    return toResource(row);
  }

  async update(userId: string, id: string, update: OrderUpdate) {
    const { count } = await this.prisma.order.updateMany({
      where: { id, userId },
      data: { ...update, updatedAt: new Date() },
    });
    if (count === 0) throw notFound();
    return this.get(userId, id);
  }

  async remove(userId: string, id: string) {
    const { count } = await this.prisma.order.deleteMany({
      where: { id, userId },
    });
    if (count === 0) throw notFound();
  }

  async exportCsv(userId: string, filter: OrderFilter) {
    // The export has no photo column, so it never reads them.
    const rows = await this.prisma.order.findMany({
      where: whereFor(userId, filter),
      include: withAgentOnly,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: MAX_EXPORT_ROWS,
    });
    return ordersCsv(rows.map(toResource));
  }
}

function whereFor(userId: string, filter: OrderFilter): Prisma.OrderWhereInput {
  const where: Prisma.OrderWhereInput = { userId };
  if (filter.status) where.status = filter.status;
  if (filter.agentId) where.agentId = filter.agentId;
  if (filter.from || filter.to) {
    where.createdAt = { gte: filter.from, lte: filter.to };
  }
  if (filter.search) {
    const contains = { contains: filter.search, mode: 'insensitive' as const };
    const orderNumber = orderNumberIn(filter.search);
    where.OR = [
      { customerName: contains },
      { phone: contains },
      { email: contains },
      ...(orderNumber !== null ? [{ orderNumber }] : []),
    ];
  }
  return where;
}
