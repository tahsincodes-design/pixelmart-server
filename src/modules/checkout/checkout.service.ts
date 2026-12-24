import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { ObjectId, type Db } from 'mongodb';
import Stripe from 'stripe';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import { findActiveEntitlementProductIds } from '../cart/cart.repository.js';
import { findPublicProductsByIds } from '../catalog/catalog.repository.js';
import type { PublicProductRow } from '../catalog/catalog.dto.js';
import type {
  CheckoutRequestItem,
  CheckoutSession,
  OrderItemSnapshot,
} from './checkout.dto.js';
import {
  createPendingOrder,
  createPendingPayment,
  findCheckoutCart,
  findOrderByCheckoutKey,
  findPaymentByOrder,
  findPaymentByCheckoutKey,
  findPendingOrder,
  isDuplicateKeyError,
  markCheckoutExpired,
  saveStripeSession,
  type StoredOrder,
  type StoredPayment,
} from './checkout.repository.js';

export interface CheckoutService {
  create(
    principal: AuthenticatedPrincipal,
    items: CheckoutRequestItem[],
    idempotencyKey?: string,
    source?: 'cart' | 'direct',
  ): Promise<{ session: CheckoutSession; replayed: boolean }>;
}

export type StripeCheckout = Pick<Stripe, 'checkout'>;
const MAX_MINOR_UNITS = 2_147_483_647;

export interface CheckoutServiceDependencies {
  stripe?: StripeCheckout;
  successUrl?: string;
  cancelUrl?: string;
}

function hash(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function makeOrderNumber(now: Date): string {
  const date = now.toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = randomBytes(5).toString('hex').toUpperCase();
  return `PM-${date}-${suffix}`;
}

function payloadHash(items: CheckoutRequestItem[]): string {
  const canonical = [...items]
    .map(({ productId, quantity }) => ({
      productId: productId.toLowerCase(),
      quantity,
    }))
    .sort((left, right) => left.productId.localeCompare(right.productId));
  return hash(JSON.stringify(canonical));
}

function resolveStripeClient(injected?: StripeCheckout): StripeCheckout {
  if (injected !== undefined) return injected;
  if (
    env.stripeSecretKey === undefined ||
    env.stripeSuccessUrl === undefined ||
    env.stripeCancelUrl === undefined
  ) {
    throw new AppError(
      503,
      'PAYMENTS_NOT_CONFIGURED',
      'Checkout is not available until Stripe is configured.',
    );
  }
  return new Stripe(env.stripeSecretKey);
}

function stripeReturnUrl(
  baseUrl: string,
  orderId: string,
  includeSessionId: boolean,
): string {
  const separator = baseUrl.includes('?') ? '&' : '?';
  const sessionParam = includeSessionId
    ? 'session_id={CHECKOUT_SESSION_ID}&'
    : '';
  return `${baseUrl}${separator}${sessionParam}order_id=${encodeURIComponent(orderId)}`;
}

function makeOrderItems(
  products: PublicProductRow[],
  buyerId: ObjectId,
): OrderItemSnapshot[] {
  return products.map((product) => {
    const productVersion = product.currentVersion;
    if (
      !Number.isSafeInteger(product.priceMinor) ||
      product.priceMinor <= 0 ||
      product.priceMinor > MAX_MINOR_UNITS ||
      product.currency !== env.marketplaceCurrency
    ) {
      throw new AppError(
        409,
        'INVALID_STATE',
        'A cart product has an invalid price or unsupported currency.',
      );
    }
    if (
      !Number.isSafeInteger(productVersion) ||
      productVersion! < 0
    ) {
      throw new AppError(
        409,
        'INVALID_STATE',
        'A cart product is missing its published version.',
      );
    }
    const sellerId = product.seller._id;
    if (sellerId.equals(buyerId)) {
      throw new AppError(
        409,
        'INVALID_STATE',
        'You cannot purchase your own product.',
      );
    }
    return {
      _id: new ObjectId().toHexString(),
      productId: product._id.toHexString(),
      productSlug: product.slug,
      productVersion: productVersion!,
      sellerId: sellerId.toHexString(),
      sellerStoreName: product.seller.storeName ?? 'Independent seller',
      categoryId: product.category._id.toHexString(),
      categoryName: product.category.name,
      categorySlug: product.category.slug,
      title: product.title,
      unitPriceMinor: product.priceMinor,
      currency: product.currency,
      quantity: 1,
      lineTotalMinor: product.priceMinor,
    };
  });
}

function totalFor(items: OrderItemSnapshot[]): number {
  const total = items.reduce((sum, item) => sum + item.lineTotalMinor, 0);
  if (
    !Number.isSafeInteger(total) ||
    total <= 0 ||
    total > MAX_MINOR_UNITS
  ) {
    throw new AppError(409, 'INVALID_STATE', 'The checkout total is invalid.');
  }
  return total;
}

function toCheckoutSession(
  order: StoredOrder,
  payment: StoredPayment,
): CheckoutSession | null {
  if (
    payment.status !== 'pending' ||
    payment.checkoutUrl === undefined ||
    payment.expiresAt === undefined
  ) {
    return null;
  }
  return {
    orderId: order._id.toHexString(),
    orderNumber: order.orderNumber,
    status: 'pending',
    amountMinor: order.totalMinor,
    currency: order.currency,
    checkoutUrl: payment.checkoutUrl,
    expiresAt: payment.expiresAt.toISOString(),
  };
}

function logStripeError(message: string, error: unknown): void {
  const name = error instanceof Error ? error.name : 'UnknownError';
  const stripeType =
    typeof error === 'object' &&
    error !== null &&
    'type' in error &&
    typeof error.type === 'string'
      ? error.type
      : undefined;
  console.error(
    JSON.stringify({
      level: 'error',
      component: 'stripe',
      message,
      error: { name, ...(stripeType === undefined ? {} : { type: stripeType }) },
    }),
  );
}

function asCheckoutConflict(): AppError {
  return new AppError(
    409,
    'CHECKOUT_CONFLICT',
    'Another checkout is already pending. Reopen that checkout or wait for it to expire.',
  );
}

export function createCheckoutService(
  db: Db,
  dependencies: CheckoutServiceDependencies = {},
): CheckoutService {
  async function ensurePayment(
    order: StoredOrder,
    keyHash: string,
  ): Promise<StoredPayment> {
    const existing = await findPaymentByCheckoutKey(db, order.buyerId, keyHash);
    if (existing !== null) {
      if (!existing.orderId.equals(order._id)) throw asCheckoutConflict();
      return existing;
    }

    const now = new Date();
    const payment: StoredPayment = {
      _id: new ObjectId(),
      provider: 'stripe',
      method: 'checkout',
      orderId: order._id,
      buyerId: order.buyerId,
      amountMinor: order.totalMinor,
      currency: order.currency,
      status: 'pending',
      checkoutIdempotencyKeyHash: keyHash,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await createPendingPayment(db, payment);
      return payment;
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      const duplicate = await findPaymentByCheckoutKey(db, order.buyerId, keyHash);
      if (duplicate !== null && duplicate.orderId.equals(order._id)) return duplicate;
      throw asCheckoutConflict();
    }
  }

  async function expireAfterPersistenceFailure(
    stripe: StripeCheckout,
    order: StoredOrder,
    payment: StoredPayment,
    sessionId: string,
  ): Promise<void> {
    try {
      const expired = await stripe.checkout.sessions.expire(sessionId);
      if (expired.status === 'expired') {
        await markCheckoutExpired(db, order._id, payment._id, new Date());
      }
    } catch (error) {
      logStripeError('Unable to confirm expiration after checkout persistence failure', error);
    }
  }

  async function expirePriorPendingOrder(
    order: StoredOrder,
    stripe: StripeCheckout,
  ): Promise<void> {
    const payment = await findPaymentByOrder(db, order._id);
    if (payment?.stripeSessionId === undefined) throw asCheckoutConflict();

    try {
      const current = await stripe.checkout.sessions.retrieve(
        payment.stripeSessionId,
      );
      if (current.status === 'complete') throw asCheckoutConflict();
      const expired =
        current.status === 'expired'
          ? current
          : await stripe.checkout.sessions.expire(payment.stripeSessionId);
      if (expired.status !== 'expired') throw asCheckoutConflict();
      await markCheckoutExpired(db, order._id, payment._id, new Date());
    } catch (error) {
      if (error instanceof AppError) throw error;
      logStripeError('Unable to expire the buyer’s previous checkout', error);
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'The previous checkout could not be confirmed as expired.',
      );
    }
  }

  async function createStripeSession(
    order: StoredOrder,
    payment: StoredPayment,
    stripe: StripeCheckout,
    successUrl: string,
    cancelUrl: string,
  ): Promise<CheckoutSession> {
    const existingSession = toCheckoutSession(order, payment);
    if (payment.stripeSessionId !== undefined) {
      try {
        const remoteSession = await stripe.checkout.sessions.retrieve(
          payment.stripeSessionId,
        );
        if (remoteSession.status === 'expired') {
          await markCheckoutExpired(db, order._id, payment._id, new Date());
          throw new AppError(
            409,
            'IDEMPOTENCY_CONFLICT',
            'This Stripe checkout expired. Start a new checkout attempt.',
          );
        }
        if (existingSession !== null) return existingSession;
      } catch (error) {
        if (error instanceof AppError) throw error;
        logStripeError('Unable to verify an existing Checkout Session', error);
        throw new AppError(
          503,
          'SERVICE_UNAVAILABLE',
          'Stripe could not verify the existing checkout. Try again shortly.',
        );
      }
    } else if (existingSession !== null) {
      return existingSession;
    }

    let stripeSession: Stripe.Checkout.Session;
    try {
      stripeSession = await stripe.checkout.sessions.create(
        {
          mode: 'payment',
          line_items: order.items.map((item) => ({
            price_data: {
              currency: item.currency.toLowerCase(),
              product_data: { name: item.title },
              unit_amount: item.unitPriceMinor,
            },
            quantity: item.quantity,
          })),
          client_reference_id: order._id.toHexString(),
          metadata: {
            orderId: order._id.toHexString(),
            buyerId: order.buyerId.toHexString(),
          },
          success_url: stripeReturnUrl(
            successUrl,
            order._id.toHexString(),
            true,
          ),
          cancel_url: stripeReturnUrl(cancelUrl, order._id.toHexString(), false),
        },
        { idempotencyKey: `pixelmart-checkout-${order._id.toHexString()}` },
      );
    } catch (error) {
      logStripeError('Checkout Session creation failed', error);
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Stripe could not start checkout. Retry this checkout in a moment.',
      );
    }

    let checkoutUrl: URL;
    if (stripeSession.url === null) {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Stripe did not return a hosted Checkout URL.',
      );
    }
    try {
      checkoutUrl = new URL(stripeSession.url);
    } catch {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Stripe returned an invalid hosted Checkout URL.',
      );
    }
    if (
      checkoutUrl.protocol !== 'https:' ||
      checkoutUrl.hostname !== 'checkout.stripe.com' ||
      !Number.isInteger(stripeSession.expires_at) ||
      stripeSession.expires_at <= Math.floor(Date.now() / 1000)
    ) {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Stripe returned an invalid hosted Checkout session.',
      );
    }

    const expiresAt = new Date(stripeSession.expires_at * 1000);
    try {
      const saved = await saveStripeSession(
        db,
        payment,
        { id: stripeSession.id, url: stripeSession.url, expiresAt },
        new Date(),
      );
      if (!saved) throw new Error('Pending payment was not found for session update.');
    } catch (error) {
      await expireAfterPersistenceFailure(
        stripe,
        order,
        payment,
        stripeSession.id,
      );
      logStripeError('Checkout Session could not be persisted', error);
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Checkout could not be saved. No payment URL was returned.',
      );
    }

    const completedPayment: StoredPayment = {
      ...payment,
      stripeSessionId: stripeSession.id,
      checkoutUrl: stripeSession.url,
      expiresAt,
    };
    const result = toCheckoutSession(order, completedPayment);
    if (result === null) {
      throw new AppError(
        503,
        'SERVICE_UNAVAILABLE',
        'Checkout could not be prepared.',
      );
    }
    return result;
  }

  async function create(
    principal: AuthenticatedPrincipal,
    requestedItems: CheckoutRequestItem[],
    suppliedIdempotencyKey?: string,
    source: 'cart' | 'direct' = 'cart',
  ): Promise<{ session: CheckoutSession; replayed: boolean }> {
    if (!ObjectId.isValid(principal.userId)) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
    }
    const buyerId = new ObjectId(principal.userId);
    const idempotencyKey = suppliedIdempotencyKey ?? randomUUID();
    const idempotencyKeyHash = hash(idempotencyKey);
    const requestPayloadHash = payloadHash(requestedItems);
    const stripe = resolveStripeClient(dependencies.stripe);
    const successUrl = dependencies.successUrl ?? env.stripeSuccessUrl;
    const cancelUrl = dependencies.cancelUrl ?? env.stripeCancelUrl;
    if (successUrl === undefined || cancelUrl === undefined) {
      throw new AppError(
        503,
        'PAYMENTS_NOT_CONFIGURED',
        'Checkout is not available until Stripe is configured.',
      );
    }

    let order = await findOrderByCheckoutKey(
      db,
      buyerId,
      idempotencyKeyHash,
    );
    if (order !== null) {
      if (order.status !== 'pending') {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'This checkout attempt is no longer pending. Start a new checkout.',
        );
      }
      if (order.checkoutPayloadHash !== requestPayloadHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'This idempotency key was already used for a different cart.',
        );
      }
      const payment = await ensurePayment(order, idempotencyKeyHash);
      return {
        session: await createStripeSession(
          order,
          payment,
          stripe,
          successUrl,
          cancelUrl,
        ),
        replayed: true,
      };
    }

    const cartResult = source === 'cart' ? await findCheckoutCart(db, buyerId) : [];
    if (source === 'cart' && cartResult === null) {
      throw new AppError(409, 'CHECKOUT_CONFLICT', 'Your cart changed or contains invalid items. Refresh it and try again.');
    }
    const cart = cartResult ?? [];
    if (source === 'cart' && cart.length === 0) {
      throw new AppError(409, 'INVALID_STATE', 'Your cart is empty.');
    }
    const productIds = source === 'cart'
      ? cart.map((item) => item.productId)
      : requestedItems.map((item) => new ObjectId(item.productId));
    if (source === 'cart') {
      const cartById = new Map(cart.map((item) => [item.productId.toHexString(), item.quantity]));
      const requestedIds = new Set(requestedItems.map((item) => item.productId.toLowerCase()));
      if (cartById.size !== requestedItems.length || [...cartById].some(([productId, quantity]) => requestedIds.has(productId) !== true || requestedItems.find((item) => item.productId.toLowerCase() === productId)?.quantity !== quantity)) {
        throw new AppError(409, 'CHECKOUT_CONFLICT', 'Your cart changed. Refresh it and try again.');
      }
    }
    const products = await findPublicProductsByIds(db, productIds);
    if (products.length !== productIds.length) {
      throw new AppError(
        404,
        'NOT_FOUND',
        'One or more cart products are no longer available. Review your cart.',
      );
    }
    const ownedIds = await findActiveEntitlementProductIds(db, buyerId, productIds);
    if (ownedIds.size > 0) {
      throw new AppError(
        409,
        'ALREADY_OWNED',
        'You already own a product in this cart. Remove it before checkout.',
      );
    }

    const items = makeOrderItems(products, buyerId);
    const currencies = new Set(items.map((item) => item.currency));
    if (
      currencies.size !== 1 ||
      !currencies.has(env.marketplaceCurrency)
    ) {
      throw new AppError(
        409,
        'INVALID_STATE',
        'All cart products must use the marketplace currency.',
      );
    }
    const now = new Date();
    const pendingOrder = await findPendingOrder(db, buyerId);
    if (pendingOrder !== null) await expirePriorPendingOrder(pendingOrder, stripe);

    order = {
      _id: new ObjectId(),
      buyerId,
      orderNumber: makeOrderNumber(now),
      status: 'pending',
      items,
      cartSnapshot: cart.map(({ productId, cartItemId, addedAt }) => ({
        productId,
        cartItemId,
        addedAt,
      })),
      totalMinor: totalFor(items),
      currency: env.marketplaceCurrency,
      checkoutIdempotencyKeyHash: idempotencyKeyHash,
      checkoutPayloadHash: requestPayloadHash,
      createdAt: now,
      updatedAt: now,
    };
    let replayed = false;
    try {
      await createPendingOrder(db, order);
    } catch (error) {
      if (!isDuplicateKeyError(error)) throw error;
      const winner = await findOrderByCheckoutKey(
        db,
        buyerId,
        idempotencyKeyHash,
      );
      if (winner === null) throw asCheckoutConflict();
      if (winner.checkoutPayloadHash !== requestPayloadHash) {
        throw new AppError(
          409,
          'IDEMPOTENCY_CONFLICT',
          'This idempotency key was already used for a different cart.',
        );
      }
      order = winner;
      replayed = true;
    }
    const payment = await ensurePayment(order, idempotencyKeyHash);
    return {
      session: await createStripeSession(
        order,
        payment,
        stripe,
        successUrl,
        cancelUrl,
      ),
      replayed,
    };
  }

  return { create };
}
