import { ObjectId, type Db, type Document } from 'mongodb';
import { AppError } from '../../shared/errors.js';
import type { StoredOrder, StoredPayment } from '../checkout/checkout.repository.js';
import type { OrderStatusView } from './orders.dto.js';

interface StoredEntitlement extends Document {
  orderId: ObjectId;
  buyerId: ObjectId;
  orderItemId: ObjectId;
  productId: ObjectId;
  status: string;
}

function notFound(): AppError {
  return new AppError(404, 'NOT_FOUND', 'The order was not found.');
}

export async function getOrderStatus(
  db: Db,
  buyerId: ObjectId,
  orderId: ObjectId,
): Promise<OrderStatusView> {
  const order = await db.collection<StoredOrder>('orders').findOne({
    _id: orderId,
    buyerId,
  });
  if (order === null) throw notFound();

  const payment = await db
    .collection<StoredPayment>('payments')
    .findOne({ orderId, buyerId });
  const entitlements = await db
    .collection<StoredEntitlement>('entitlements')
    .find({ orderId, buyerId, status: 'active' })
    .toArray();
  const fulfilled =
    order.status === 'paid' &&
    payment?.status === 'paid' &&
    entitlements.length === order.items.length &&
    new Set(entitlements.map(({ orderItemId }) => orderItemId.toHexString()))
      .size === order.items.length &&
    order.items.every((item) =>
      entitlements.some(
        (entitlement) =>
          entitlement.orderItemId.toHexString() === item._id &&
          entitlement.productId.toHexString() === item.productId,
      ),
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
