import { ObjectId, type Db } from 'mongodb';
import { AppError } from '../../shared/errors.js';
import { buildPaginationMeta, type PaginatedResult } from '../../shared/http.js';
import {
  findBuyerOrder,
  findBuyerPayment,
  findEntitlementsForOrders,
  findOrderEntitlements,
  findPaymentsForOrders,
  listBuyerOrders,
  type StoredOrder,
  type StoredOrderEntitlement,
  type StoredPayment,
} from '../checkout/checkout.repository.js';
import type {
  OrderListQuery,
  OrderStatusView,
  OrderView,
} from './orders.dto.js';

function notFound(): AppError {
  return new AppError(404, 'NOT_FOUND', 'The order was not found.');
}

function isFulfilled(
  order: StoredOrder,
  entitlements: StoredOrderEntitlement[],
  payment: StoredPayment | undefined,
): boolean {
  const orderEntitlements = entitlements.filter(({ orderId }) =>
    orderId.equals(order._id),
  );
  return (
    order.status === 'paid' &&
    payment?.status === 'paid' &&
    orderEntitlements.length === order.items.length &&
    new Set(orderEntitlements.map(({ orderItemId }) => orderItemId.toHexString()))
      .size === order.items.length &&
    order.items.every((item) =>
      orderEntitlements.some(
        (entitlement) =>
          entitlement.orderItemId.toHexString() === item._id &&
          entitlement.productId.toHexString() === item.productId,
      ),
    )
  );
}

function toOrderView(
  order: StoredOrder,
  payment: StoredPayment | undefined,
  entitlements: StoredOrderEntitlement[],
): OrderView {
  const fulfilled = isFulfilled(order, entitlements, payment);
  return {
    orderId: order._id.toHexString(),
    orderNumber: order.orderNumber,
    status: order.status,
    paymentStatus: payment?.status ?? null,
    fulfillmentStatus: fulfilled ? 'fulfilled' : 'pending',
    fulfilled,
    items: order.items.map((item) => ({
      productId: item.productId,
      productSlug: item.productSlug,
      title: item.title,
      quantity: item.quantity,
      unitPriceMinor: item.unitPriceMinor,
      lineTotalMinor: item.lineTotalMinor,
      currency: item.currency,
      downloadAvailable:
        order.status === 'paid' &&
        payment?.status === 'paid' &&
        entitlements.some(
          (entitlement) =>
            entitlement.orderId.equals(order._id) &&
            entitlement.buyerId.equals(order.buyerId) &&
            entitlement.orderItemId.toHexString() === item._id &&
            entitlement.productId.toHexString() === item.productId &&
            entitlement.sellerId.toHexString() === item.sellerId &&
            entitlement.productVersion === item.productVersion,
        ),
    })),
    subtotalMinor: order.items.reduce(
      (subtotal, item) => subtotal + item.lineTotalMinor,
      0,
    ),
    totalMinor: order.totalMinor,
    currency: order.currency,
    createdAt: order.createdAt.toISOString(),
    paidAt: order.paidAt instanceof Date ? order.paidAt.toISOString() : null,
  };
}

function paymentForOrder(
  order: StoredOrder,
  payments: StoredPayment[],
): StoredPayment | undefined {
  return payments.find(({ orderId }) => orderId.equals(order._id));
}

export async function listOrders(
  db: Db,
  buyerId: ObjectId,
  query: OrderListQuery,
): Promise<PaginatedResult<OrderView>> {
  const { docs, total } = await listBuyerOrders(
    db,
    buyerId,
    (query.page - 1) * query.limit,
    query.limit,
    query.status,
  );
  const orderIds = docs.map(({ _id }) => _id);
  const [payments, entitlements] = await Promise.all([
    findPaymentsForOrders(db, buyerId, orderIds),
    findEntitlementsForOrders(db, buyerId, orderIds),
  ]);
  return {
    data: docs.map((order) =>
      toOrderView(order, paymentForOrder(order, payments), entitlements),
    ),
    meta: buildPaginationMeta(query.page, query.limit, total),
  };
}

export async function getOrder(
  db: Db,
  buyerId: ObjectId,
  orderId: ObjectId,
): Promise<OrderView> {
  const order = await findBuyerOrder(db, buyerId, orderId);
  if (order === null) throw notFound();
  const [payments, entitlements] = await Promise.all([
    findPaymentsForOrders(db, buyerId, [orderId]),
    findEntitlementsForOrders(db, buyerId, [orderId]),
  ]);
  return toOrderView(order, paymentForOrder(order, payments), entitlements);
}

export async function getOrderStatus(
  db: Db,
  buyerId: ObjectId,
  orderId: ObjectId,
): Promise<OrderStatusView> {
  const order = await findBuyerOrder(db, buyerId, orderId);
  if (order === null) throw notFound();

  const [payment, entitlements] = await Promise.all([
    findBuyerPayment(db, buyerId, orderId),
    findOrderEntitlements(db, buyerId, orderId),
  ]);
  const fulfilled = isFulfilled(
    order,
    entitlements,
    payment === null ? undefined : payment,
  );

  return {
    orderId: order._id.toHexString(),
    orderNumber: order.orderNumber,
    status: order.status,
    paymentStatus: payment?.status ?? null,
    fulfillmentStatus: fulfilled ? 'fulfilled' : 'pending',
    fulfilled,
    amountMinor: order.totalMinor,
    currency: order.currency,
    paidAt: order.paidAt instanceof Date ? order.paidAt.toISOString() : null,
  };
}
