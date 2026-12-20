import { ObjectId, type Db, type Document, type Filter } from 'mongodb';
import type { OrderItemSnapshot } from './checkout.dto.js';

export interface CheckoutCartItem {
  productId: ObjectId;
  cartItemId: ObjectId;
  quantity: 1;
  addedAt: Date;
}

export interface CheckoutCartSnapshotItem {
  productId: ObjectId;
  cartItemId: ObjectId;
  addedAt: Date;
}

export interface StoredOrder extends Document {
  _id: ObjectId;
  buyerId: ObjectId;
  orderNumber: string;
  status: 'pending' | 'paid' | 'failed' | 'expired';
  items: OrderItemSnapshot[];
  cartSnapshot?: CheckoutCartSnapshotItem[];
  totalMinor: number;
  currency: string;
  checkoutIdempotencyKeyHash: string;
  checkoutPayloadHash: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface StoredPayment extends Document {
  _id: ObjectId;
  provider?: 'stripe';
  method?: 'checkout';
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

export interface StoredOrderEntitlement extends Document {
  orderId: ObjectId;
  buyerId: ObjectId;
  orderItemId: ObjectId;
  productId: ObjectId;
  sellerId: ObjectId;
  productVersion: number;
  status: string;
}

export interface StoredDownloadEntitlement extends StoredOrderEntitlement {
  sellerId: ObjectId;
  productVersion: number;
}

const ORDER_READ_PROJECTION = {
  _id: 1,
  buyerId: 1,
  orderNumber: 1,
  status: 1,
  items: 1,
  totalMinor: 1,
  currency: 1,
  createdAt: 1,
  paidAt: 1,
} as const;

const PAYMENT_READ_PROJECTION = {
  orderId: 1,
  buyerId: 1,
  status: 1,
} as const;

const ENTITLEMENT_READ_PROJECTION = {
  orderId: 1,
  buyerId: 1,
  orderItemId: 1,
  productId: 1,
  sellerId: 1,
  productVersion: 1,
  status: 1,
} as const;

export async function listBuyerOrders(
  db: Db,
  buyerId: ObjectId,
  skip: number,
  limit: number,
  status?: StoredOrder['status'],
): Promise<{ docs: StoredOrder[]; total: number }> {
  const filter: Filter<StoredOrder> = { buyerId };
  if (status !== undefined) filter.status = status;
  const collection = db.collection<StoredOrder>('orders');
  const [docs, total] = await Promise.all([
    collection
      .find(filter, { projection: ORDER_READ_PROJECTION })
      .sort({ createdAt: -1, _id: -1 })
      .skip(skip)
      .limit(limit)
      .toArray(),
    collection.countDocuments(filter),
  ]);
  return { docs, total };
}

export async function findBuyerOrder(
  db: Db,
  buyerId: ObjectId,
  orderId: ObjectId,
): Promise<StoredOrder | null> {
  return db.collection<StoredOrder>('orders').findOne(
    { _id: orderId, buyerId },
    { projection: ORDER_READ_PROJECTION },
  );
}

export async function findPaymentsForOrders(
  db: Db,
  buyerId: ObjectId,
  orderIds: ObjectId[],
): Promise<StoredPayment[]> {
  return db
    .collection<StoredPayment>('payments')
    .find(
      { buyerId, orderId: { $in: orderIds } },
      { projection: PAYMENT_READ_PROJECTION },
    )
    .toArray();
}

export async function findEntitlementsForOrders(
  db: Db,
  buyerId: ObjectId,
  orderIds: ObjectId[],
): Promise<StoredOrderEntitlement[]> {
  return db
    .collection<StoredOrderEntitlement>('entitlements')
    .find(
      { buyerId, orderId: { $in: orderIds }, status: 'active' },
      { projection: ENTITLEMENT_READ_PROJECTION },
    )
    .toArray();
}

export async function findBuyerPayment(
  db: Db,
  buyerId: ObjectId,
  orderId: ObjectId,
): Promise<StoredPayment | null> {
  return db.collection<StoredPayment>('payments').findOne(
    { orderId, buyerId },
    { projection: PAYMENT_READ_PROJECTION },
  );
}

export async function findOrderEntitlements(
  db: Db,
  buyerId: ObjectId,
  orderId: ObjectId,
): Promise<StoredOrderEntitlement[]> {
  return db
    .collection<StoredOrderEntitlement>('entitlements')
    .find(
      { orderId, buyerId, status: 'active' },
      { projection: ENTITLEMENT_READ_PROJECTION },
    )
    .toArray();
}

export async function findActiveProductEntitlement(
  db: Db,
  buyerId: ObjectId,
  productId: ObjectId,
): Promise<StoredDownloadEntitlement | null> {
  return db.collection<StoredDownloadEntitlement>('entitlements').findOne(
    { buyerId, productId, status: 'active' },
    {
      projection: {
        _id: 0,
        buyerId: 1,
        orderId: 1,
        orderItemId: 1,
        productId: 1,
        sellerId: 1,
        productVersion: 1,
        status: 1,
      },
    },
  );
}

interface UserDocument extends Document {
  cart?: {
    items?: Array<{
      productId?: unknown;
      cartItemId?: unknown;
      quantity?: unknown;
      addedAt?: unknown;
    }>;
    updatedAt?: unknown;
  };
}

export async function findCheckoutCart(
  db: Db,
  buyerId: ObjectId,
): Promise<CheckoutCartItem[] | null> {
  const users = db.collection<UserDocument>('users');
  const user = await users.findOne(
    { _id: buyerId },
    { projection: { _id: 0, 'cart.items': 1, 'cart.updatedAt': 1 } },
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
    ): item is {
      productId: ObjectId;
      cartItemId?: ObjectId;
      quantity: 1;
      addedAt: Date;
    } =>
      item.productId instanceof ObjectId &&
      (item.cartItemId === undefined || item.cartItemId instanceof ObjectId) &&
      item.quantity === 1 &&
      item.addedAt instanceof Date &&
      Number.isFinite(item.addedAt.getTime()),
  );
  if (validItems.length !== items.length) return null;

  const cartUpdatedAt = user.cart?.updatedAt;
  for (const item of validItems) {
    if (item.cartItemId !== undefined) continue;
    const cartItemId = new ObjectId();
    const updated = await users.updateOne(
      {
        _id: buyerId,
        'cart.updatedAt': cartUpdatedAt instanceof Date ? cartUpdatedAt : null,
        'cart.items': {
          $elemMatch: {
            productId: item.productId,
            addedAt: item.addedAt,
            cartItemId: { $exists: false },
          },
        },
      },
      { $set: { 'cart.items.$.cartItemId': cartItemId } },
    );
    if (updated.matchedCount !== 1) return null;
  }

  const refreshed = await users.findOne(
    { _id: buyerId },
    { projection: { _id: 0, 'cart.items': 1, 'cart.updatedAt': 1 } },
  );
  const refreshedUpdatedAt = refreshed?.cart?.updatedAt;
  if (
    refreshed === null ||
    (cartUpdatedAt instanceof Date &&
      (!(refreshedUpdatedAt instanceof Date) ||
        refreshedUpdatedAt.getTime() !== cartUpdatedAt.getTime())) ||
    (cartUpdatedAt == null && refreshed.cart?.updatedAt instanceof Date)
  ) {
    return null;
  }
  const refreshedItems = refreshed.cart?.items;
  if (refreshedItems === undefined) return [];
  if (!Array.isArray(refreshedItems)) return null;
  const identifiedItems = refreshedItems.filter(
    (
      item,
    ): item is {
      productId: ObjectId;
      cartItemId: ObjectId;
      quantity: 1;
      addedAt: Date;
    } =>
      item.productId instanceof ObjectId &&
      item.cartItemId instanceof ObjectId &&
      item.quantity === 1 &&
      item.addedAt instanceof Date &&
      Number.isFinite(item.addedAt.getTime()),
  );
  if (identifiedItems.length !== refreshedItems.length) return null;
  if (
    identifiedItems.length !== validItems.length ||
    validItems.some((previous) => {
      const current = identifiedItems.find((item) =>
        item.productId.equals(previous.productId),
      );
      return (
        current === undefined ||
        current.addedAt.getTime() !== previous.addedAt.getTime() ||
        (previous.cartItemId !== undefined &&
          !current.cartItemId.equals(previous.cartItemId))
      );
    })
  ) {
    return null;
  }
  return identifiedItems.map(({ productId, cartItemId, addedAt }) => ({
    productId,
    cartItemId,
    quantity: 1,
    addedAt,
  }));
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
