import { ObjectId, type Db, type Document } from 'mongodb';
import type { OrderItemSnapshot } from './checkout.dto.js';

export interface CheckoutCartItem {
  productId: ObjectId;
  quantity: 1;
}

export interface StoredOrder extends Document {
  _id: ObjectId;
  buyerId: ObjectId;
  orderNumber: string;
  status: 'pending' | 'paid' | 'failed' | 'expired';
  items: OrderItemSnapshot[];
  totalMinor: number;
  currency: string;
  checkoutIdempotencyKeyHash: string;
  checkoutPayloadHash: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredPayment extends Document {
  _id: ObjectId;
  orderId: ObjectId;
  buyerId: ObjectId;
  amountMinor: number;
  currency: string;
  status: 'pending' | 'paid' | 'failed' | 'expired';
  checkoutIdempotencyKeyHash: string;
  stripeSessionId?: string;
  checkoutUrl?: string;
  expiresAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

interface UserDocument extends Document {
  cart?: {
    items?: Array<{
      productId?: unknown;
      quantity?: unknown;
    }>;
  };
}

export async function findCheckoutCart(
  db: Db,
  buyerId: ObjectId,
): Promise<CheckoutCartItem[] | null> {
  const user = await db.collection<UserDocument>('users').findOne(
    { _id: buyerId },
    { projection: { _id: 0, 'cart.items': 1 } },
  );
  if (user === null) return null;

  const items = user.cart?.items;
  if (items === undefined) return [];
  if (!Array.isArray(items)) {
    return null;
  }
  const validItems = items.filter(
    (
      item,
    ): item is { productId: ObjectId; quantity: 1 } =>
      item.productId instanceof ObjectId && item.quantity === 1,
  );
  if (validItems.length !== items.length) return null;
  return validItems.map(({ productId }) => ({ productId, quantity: 1 }));
}

export async function findOrderByCheckoutKey(
  db: Db,
  buyerId: ObjectId,
  keyHash: string,
): Promise<StoredOrder | null> {
  return db.collection<StoredOrder>('orders').findOne({
    buyerId,
    checkoutIdempotencyKeyHash: keyHash,
  });
}

export async function findPendingOrder(
  db: Db,
  buyerId: ObjectId,
): Promise<StoredOrder | null> {
  return db.collection<StoredOrder>('orders').findOne({
    buyerId,
    status: 'pending',
  });
}

export async function findPaymentByOrder(
  db: Db,
  orderId: ObjectId,
): Promise<StoredPayment | null> {
  return db.collection<StoredPayment>('payments').findOne({ orderId });
}

export async function findPaymentByCheckoutKey(
  db: Db,
  buyerId: ObjectId,
  keyHash: string,
): Promise<StoredPayment | null> {
  return db.collection<StoredPayment>('payments').findOne({
    buyerId,
    checkoutIdempotencyKeyHash: keyHash,
  });
}

export async function createPendingOrder(
  db: Db,
  order: StoredOrder,
): Promise<void> {
  await db.collection<StoredOrder>('orders').insertOne(order);
}

export async function createPendingPayment(
  db: Db,
  payment: StoredPayment,
): Promise<void> {
  await db.collection<StoredPayment>('payments').insertOne(payment);
}

export async function saveStripeSession(
  db: Db,
  payment: StoredPayment,
  session: { id: string; url: string; expiresAt: Date },
  updatedAt: Date,
): Promise<boolean> {
  const result = await db.collection<StoredPayment>('payments').updateOne(
    { _id: payment._id, orderId: payment.orderId, status: 'pending' },
    {
      $set: {
        stripeSessionId: session.id,
        checkoutUrl: session.url,
        expiresAt: session.expiresAt,
        updatedAt,
      },
    },
  );
  return result.matchedCount === 1;
}

export async function markCheckoutExpired(
  db: Db,
  orderId: ObjectId,
  paymentId: ObjectId,
  updatedAt: Date,
): Promise<void> {
  await db.collection('payments').updateOne(
    { _id: paymentId, orderId, status: 'pending' },
    { $set: { status: 'expired', expiredAt: updatedAt, updatedAt } },
  );
  await db.collection('orders').updateOne(
    { _id: orderId, status: 'pending' },
    { $set: { status: 'expired', expiredAt: updatedAt, updatedAt } },
  );
}

export function isDuplicateKeyError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    error.code === 11000
  );
}
