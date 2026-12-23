import type { Db, IndexDescription, IndexDirection } from 'mongodb';

/**
 * Approved business collections whose indexes are managed by this module.
 *
 * Better Auth adapter-owned infrastructure collections (session/account/
 * verification/jwks and any other auth collections) are intentionally excluded
 * and are never modified here.
 */
export const BUSINESS_COLLECTIONS = [
  'users',
  'categories',
  'products',
  'orders',
  'payments',
  'reviews',
  'seller_subscriptions',
  'seller_listing_usage',
  'seller_billing',
] as const;

export type BusinessCollectionName = (typeof BUSINESS_COLLECTIONS)[number];
export const PAYMENT_OPERATIONAL_COLLECTIONS = [
  'entitlements',
  'webhook_events',
] as const;
export type PaymentOperationalCollectionName =
  (typeof PAYMENT_OPERATIONAL_COLLECTIONS)[number];
type IndexedCollectionName =
  | BusinessCollectionName
  | PaymentOperationalCollectionName;

export interface BusinessIndexDefinition {
  readonly name: string;
  readonly key: Readonly<Record<string, IndexDirection>>;
  readonly unique?: boolean;
  readonly sparse?: boolean;
  readonly partialFilterExpression?: Readonly<Record<string, unknown>>;
  readonly weights?: Readonly<Record<string, number>>;
  readonly default_language?: string;
}

/**
 * Single source of truth for business indexes (docs/database-design.md §13.2).
 * Definitions are additive only; ensureIndexes never drops collections or
 * indexes and never modifies an existing index that conflicts with a definition.
 */
export const BUSINESS_INDEXES: Readonly<
  Record<BusinessCollectionName, readonly BusinessIndexDefinition[]>
> = {
  users: [
    {
      name: 'users_email_unique',
      key: { email: 1 },
      unique: true,
    },
    {
      name: 'users_role_blocked_created',
      key: { role: 1, blocked: 1, deletedAt: 1, createdAt: -1 },
    },
    {
      name: 'users_blocked_created',
      key: { blocked: 1, deletedAt: 1, createdAt: -1 },
    },
    {
      name: 'users_seller_application_id_unique',
      key: { 'sellerApplications._id': 1 },
      unique: true,
      partialFilterExpression: { 'sellerApplications.0': { $exists: true } },
    },
    {
      name: 'users_seller_applications_queue',
      key: {
        'sellerApplications.status': 1,
        'sellerApplications.submittedAt': 1,
      },
    },
    { name: 'users_seller_application_queue', key: { 'sellerApplication.status': 1, 'sellerApplication.submittedAt': 1 } },
  ],
  categories: [
    {
      name: 'categories_slug_unique',
      key: { slug: 1 },
      unique: true,
    },
    {
      name: 'categories_active_name',
      key: { active: 1, deletedAt: 1, name: 1 },
    },
    {
      name: 'categories_admin_name',
      key: { deletedAt: 1, name: 1 },
    },
  ],
  products: [
    {
      name: 'products_slug_unique',
      key: { slug: 1 },
      unique: true,
    },
    {
      name: 'products_catalog_newest',
      key: {
        status: 1,
        published: 1,
        deletedAt: 1,
        createdAt: -1,
        _id: -1,
      },
    },
    {
      name: 'products_catalog_price',
      key: {
        status: 1,
        published: 1,
        deletedAt: 1,
        priceMinor: 1,
        _id: 1,
      },
    },
    {
      name: 'products_catalog_category_newest',
      key: {
        status: 1,
        published: 1,
        deletedAt: 1,
        categoryId: 1,
        createdAt: -1,
        _id: -1,
      },
    },
    {
      name: 'products_catalog_category_price',
      key: {
        status: 1,
        published: 1,
        deletedAt: 1,
        categoryId: 1,
        priceMinor: 1,
        _id: 1,
      },
    },
    {
      name: 'products_keyword_text',
      key: { title: 'text', description: 'text' },
      weights: { title: 5, description: 1 },
      default_language: 'english',
    },
    {
      name: 'products_seller_updated',
      key: { sellerId: 1, deletedAt: 1, updatedAt: -1 },
    },
    {
      name: 'products_moderation_updated',
      key: { status: 1, deletedAt: 1, updatedAt: -1 },
    },
    {
      name: 'products_category_ref',
      key: { categoryId: 1 },
    },
  ],
  orders: [
    {
      name: 'orders_order_number_unique',
      key: { orderNumber: 1 },
      unique: true,
    },
    {
      name: 'orders_buyer_created',
      key: { buyerId: 1, createdAt: -1, _id: -1 },
    },
    {
      name: 'orders_pending_buyer_unique',
      key: { buyerId: 1 },
      unique: true,
      partialFilterExpression: { status: 'pending' },
    },
    {
      name: 'orders_admin_status_created',
      key: { status: 1, createdAt: -1, _id: -1 },
    },
    {
      name: 'orders_paid_at',
      key: { status: 1, paidAt: -1, _id: -1 },
    },
    {
      name: 'orders_seller_paid',
      key: { 'items.sellerId': 1, status: 1, paidAt: -1 },
    },
    {
      name: 'orders_entitlement_product_unique',
      key: { buyerId: 1, 'entitlements.productId': 1 },
      unique: true,
      partialFilterExpression: { 'entitlements.0': { $exists: true } },
    },
  ],
  payments: [
    {
      name: 'payments_order_unique',
      key: { orderId: 1 },
      unique: true,
    },
    {
      name: 'payments_stripe_session_unique',
      key: { stripeSessionId: 1 },
      unique: true,
      sparse: true,
    },
    {
      name: 'payments_stripe_intent_unique',
      key: { stripePaymentIntentId: 1 },
      unique: true,
      partialFilterExpression: { stripePaymentIntentId: { $type: 'string' } },
    },
    {
      name: 'payments_webhook_event_unique',
      key: { 'webhookEvents.eventId': 1 },
      unique: true,
      partialFilterExpression: { 'webhookEvents.0': { $exists: true } },
    },
    {
      name: 'payments_checkout_idempotency_unique',
      key: { buyerId: 1, checkoutIdempotencyKeyHash: 1 },
      unique: true,
      partialFilterExpression: {
        checkoutIdempotencyKeyHash: { $type: 'string' },
      },
    },
    {
      name: 'payments_status_updated',
      key: { status: 1, updatedAt: -1 },
    },
  ],
  reviews: [
    {
      name: 'reviews_buyer_product_unique',
      key: { buyerId: 1, productId: 1 },
      unique: true,
    },
    {
      name: 'reviews_order_item_unique',
      key: { orderId: 1, orderItemId: 1 },
      unique: true,
    },
    {
      name: 'reviews_product_public',
      key: { productId: 1, status: 1, deletedAt: 1, createdAt: -1, _id: -1 },
    },
    {
      name: 'reviews_moderation_queue',
      key: { status: 1, deletedAt: 1, createdAt: -1 },
    },
  ],
  seller_subscriptions: [
    { name: 'seller_subscriptions_seller_unique', key: { sellerId: 1 }, unique: true },
    { name: 'seller_subscriptions_stripe_unique', key: { stripeSubscriptionId: 1 }, unique: true, sparse: true },
    { name: 'seller_subscriptions_seller_status', key: { sellerId: 1, status: 1, currentPeriodEnd: -1 } },
  ],
  seller_listing_usage: [
    { name: 'seller_listing_usage_seller_month_unique', key: { sellerId: 1, month: 1 }, unique: true },
  ],
  seller_billing: [
    { name: 'seller_billing_invoice_unique', key: { stripeInvoiceId: 1 }, unique: true },
    { name: 'seller_billing_seller_created', key: { sellerId: 1, createdAt: -1 } },
  ],
};

export const PAYMENT_OPERATIONAL_INDEXES: Readonly<
  Record<PaymentOperationalCollectionName, readonly BusinessIndexDefinition[]>
> = {
  entitlements: [
    {
      name: 'entitlements_buyer_product_unique',
      key: { buyerId: 1, productId: 1 },
      unique: true,
    },
    {
      name: 'entitlements_order',
      key: { orderId: 1 },
    },
  ],
  webhook_events: [
    {
      name: 'webhook_events_provider_event_unique',
      key: { provider: 1, eventId: 1 },
      unique: true,
    },
  ],
};

export interface EnsureIndexesResult {
  readonly collections: readonly IndexedCollectionName[];
  readonly created: readonly string[];
  readonly unchanged: readonly string[];
  readonly skippedExistingEquivalent: readonly string[];
}

/** Canonical, order-insensitive serialization for comparing option objects. */
function canonicalize(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(',')}]`;
  }
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const entries = Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalize(record[key])}`);
    return `{${entries.join(',')}}`;
  }
  return JSON.stringify(value);
}

function sameObject(
  left: Readonly<Record<string, unknown>> | undefined,
  right: Readonly<Record<string, unknown>> | undefined,
): boolean {
  return canonicalize(left ?? null) === canonicalize(right ?? null);
}

function isTextDefinition(definition: BusinessIndexDefinition): boolean {
  return Object.values(definition.key).includes('text');
}

function sameKeyOrder(
  existingKey: Readonly<Record<string, unknown>>,
  desiredKey: Readonly<Record<string, unknown>>,
): boolean {
  const existingEntries = Object.entries(existingKey);
  const desiredEntries = Object.entries(desiredKey);
  if (existingEntries.length !== desiredEntries.length) return false;

  return desiredEntries.every(([field, direction], index) => {
    const existingEntry = existingEntries[index];
    return (
      existingEntry !== undefined &&
      existingEntry[0] === field &&
      existingEntry[1] === direction
    );
  });
}

/**
 * Checks whether an existing index already satisfies a desired definition.
 * Text indexes are reported by MongoDB using internal `_fts`/`_ftsx` keys, so
 * they are matched by their text weights and language instead.
 */
function matchesDefinition(
  existing: IndexDescription,
  desired: BusinessIndexDefinition,
): boolean {
  if (isTextDefinition(desired)) {
    const existingKey = existing.key as Readonly<Record<string, unknown>>;
    const isText = existingKey._fts === 'text' && existingKey._ftsx === 1;
    if (!isText) return false;

    const existingWeights = existing.weights as
      | Readonly<Record<string, unknown>>
      | undefined;
    return (
      sameObject(
        existingWeights as Readonly<Record<string, unknown>> | undefined,
        desired.weights,
      ) &&
      existing.default_language === desired.default_language &&
      Boolean(existing.unique) === Boolean(desired.unique) &&
      Boolean(existing.sparse) === Boolean(desired.sparse) &&
      sameObject(
        existing.partialFilterExpression as
          | Readonly<Record<string, unknown>>
          | undefined,
        desired.partialFilterExpression,
      )
    );
  }

  return (
    sameKeyOrder(
      existing.key as Readonly<Record<string, unknown>>,
      desired.key,
    ) &&
    Boolean(existing.unique) === Boolean(desired.unique) &&
    Boolean(existing.sparse) === Boolean(desired.sparse) &&
    sameObject(
      existing.partialFilterExpression as
        | Readonly<Record<string, unknown>>
        | undefined,
      desired.partialFilterExpression,
    )
  );
}

async function listExistingIndexes(
  db: Db,
  collection: IndexedCollectionName,
): Promise<IndexDescription[]> {
  const collectionExists =
    (
      await db
        .listCollections({ name: collection }, { nameOnly: true })
        .toArray()
    ).length > 0;

  if (!collectionExists) return [];
  return db.collection(collection).indexes();
}

function toIndexDescription(
  definition: BusinessIndexDefinition,
): IndexDescription {
  const description: IndexDescription = {
    name: definition.name,
    key: { ...definition.key },
  };

  if (definition.unique === true) description.unique = true;
  if (definition.sparse === true) description.sparse = true;
  if (definition.partialFilterExpression !== undefined) {
    description.partialFilterExpression = {
      ...definition.partialFilterExpression,
    };
  }
  if (definition.weights !== undefined) {
    description.weights = { ...definition.weights };
  }
  if (definition.default_language !== undefined) {
    description.default_language = definition.default_language;
  }

  return description;
}

/**
 * Idempotently creates the approved business indexes without dropping any
 * collection or existing index. Existing indexes managed by another component
 * (for example the Better Auth adapter on `users`) are left untouched:
 * - an equivalent existing index under another name is reused, not duplicated;
 * - a same-name index with a different definition raises an error.
 */
export async function ensureIndexes(db: Db): Promise<EnsureIndexesResult> {
  const created: string[] = [];
  const unchanged: string[] = [];
  const skippedExistingEquivalent: string[] = [];

  const indexedCollections: readonly IndexedCollectionName[] = [
    ...BUSINESS_COLLECTIONS,
    ...PAYMENT_OPERATIONAL_COLLECTIONS,
  ];

  for (const collection of indexedCollections) {
    const desiredDefinitions =
      collection === 'entitlements' || collection === 'webhook_events'
        ? PAYMENT_OPERATIONAL_INDEXES[collection]
        : BUSINESS_INDEXES[collection];
    const existingIndexes = await listExistingIndexes(db, collection);
    const pending: IndexDescription[] = [];

    for (const definition of desiredDefinitions) {
      const sameName = existingIndexes.find(
        (existing) => existing.name === definition.name,
      );

      if (sameName !== undefined) {
        if (!matchesDefinition(sameName, definition)) {
          throw new Error(
            `Index "${definition.name}" on "${collection}" already exists with a different definition; refusing to modify it.`,
          );
        }
        unchanged.push(`${collection}.${definition.name}`);
        continue;
      }

      const equivalent = existingIndexes.find((existing) =>
        matchesDefinition(existing, definition),
      );

      if (equivalent !== undefined) {
        skippedExistingEquivalent.push(
          `${collection}.${definition.name} (using existing ${equivalent.name ?? 'unnamed'} index)`,
        );
        continue;
      }

      pending.push(toIndexDescription(definition));
    }

    if (pending.length > 0) {
      await db.collection(collection).createIndexes(pending);
      for (const definition of pending) {
        created.push(`${collection}.${definition.name ?? ''}`);
      }
    }
  }

  return {
    collections: BUSINESS_COLLECTIONS,
    created,
    unchanged,
    skippedExistingEquivalent,
  };
}
