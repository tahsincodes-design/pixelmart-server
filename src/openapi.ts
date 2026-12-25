import { z } from 'zod';
import {
  adminCategorySchema,
  categoryPublicSchema,
} from './modules/categories/categories.dto.js';
import { adminProductSchema } from './modules/admin-products/admin-products.dto.js';
import {
  catalogSearchMetaSchema,
} from './modules/ai/ai.dto.js';
import {
  catalogSearchBodySchema,
  listingAssistantBodySchema,
  listingAssistantOutputSchema,
  moderationAssistOutputSchema,
} from './modules/ai/ai.validator.js';
import {
  adminProductIdParamsSchema,
  adminProductListQuerySchema,
  productModerationBodySchema,
} from './modules/admin-products/admin-products.validator.js';
import {
  adminCategoryListQuerySchema,
  sellerCategoryListQuerySchema,
  categoryIdParamsSchema,
  createCategoryBodySchema,
  createSellerCategoryBodySchema,
  deleteCategoryBodySchema,
  publicCategoryListQuerySchema,
  updateCategoryBodySchema,
} from './modules/categories/categories.validator.js';
import {
  previewMediaSchema,
  publicProductCardSchema,
  publicProductDetailSchema,
} from './modules/catalog/catalog.dto.js';
import { cartSchema } from './modules/cart/cart.dto.js';
import {
  addCartItemBodySchema,
  cartProductIdParamsSchema,
} from './modules/cart/cart.validator.js';
import { checkoutSessionSchema } from './modules/checkout/checkout.dto.js';
import { checkoutBodySchema } from './modules/checkout/checkout.validator.js';
import { downloadProductIdParamsSchema } from './modules/downloads/downloads.dto.js';
import {
  orderIdParamsSchema,
  orderListQuerySchema,
  orderReconcileBodySchema,
  orderSchema,
  orderStatusSchema,
} from './modules/orders/orders.dto.js';
import {
  catalogListQuerySchema,
  productSlugParamsSchema,
} from './modules/catalog/catalog.validator.js';
import { sellerProductSchema } from './modules/seller-products/seller-products.dto.js';
import { analyticsRangeSchema } from './modules/analytics/analytics.routes.js';
import {
  archiveSellerProductBodySchema,
  createSellerProductBodySchema,
  sellerProductIdParamsSchema,
  sellerProductListQuerySchema,
  submitSellerProductBodySchema,
  unpublishSellerProductBodySchema,
  updateSellerProductBodySchema,
} from './modules/seller-products/seller-products.validator.js';

type JsonObject = Record<string, unknown>;

const paginationMetaSchema = z.strictObject({
  page: z.number().int(),
  limit: z.number().int(),
  total: z.number().int(),
  totalPages: z.number().int(),
});

const errorAttachmentSchema = z.strictObject({
  field: z.string(),
  message: z.string(),
});

const errorEnvelopeSchema = z.strictObject({
  error: z.strictObject({
    code: z.string(),
    message: z.string(),
    details: z.array(errorAttachmentSchema).optional(),
    requestId: z.string(),
  }),
});

function jsonSchema(schema: z.ZodType, io: 'input' | 'output'): JsonObject {
  const generated = z.toJSONSchema(schema, {
    target: 'draft-2020-12',
    io,
    unrepresentable: 'any',
  }) as JsonObject;
  delete generated.$schema;
  return generated;
}

function inputProperties(schema: z.ZodType): {
  properties: Record<string, JsonObject>;
  required: Set<string>;
} {
  const generated = jsonSchema(schema, 'input');
  const properties =
    typeof generated.properties === 'object' && generated.properties !== null
      ? (generated.properties as Record<string, JsonObject>)
      : {};
  const required = new Set(
    Array.isArray(generated.required)
      ? (generated.required as unknown[]).filter(
          (value): value is string => typeof value === 'string',
        )
      : [],
  );
  return { properties, required };
}

function parametersFromObjectSchema(
  schema: z.ZodType,
  location: 'path' | 'query',
): JsonObject[] {
  const { properties, required } = inputProperties(schema);
  return Object.entries(properties).map(([name, property]) => ({
    name,
    in: location,
    required: location === 'path' ? true : required.has(name),
    schema: property,
  }));
}

function requestBody(schema: z.ZodType): JsonObject {
  return {
    required: true,
    content: {
      'application/json': {
        schema: jsonSchema(schema, 'input'),
      },
    },
  };
}

function schemaRef(name: string): JsonObject {
  return { $ref: `#/components/schemas/${name}` };
}

function singleEnvelope(schemaName: string): JsonObject {
  return {
    type: 'object',
    required: ['data'],
    properties: {
      data: schemaRef(schemaName),
    },
  };
}

function collectionEnvelope(schemaName: string): JsonObject {
  return {
    type: 'object',
    required: ['data', 'meta'],
    properties: {
      data: {
        type: 'array',
        items: schemaRef(schemaName),
      },
      meta: schemaRef('PaginationMeta'),
    },
  };
}

function response(description: string, schema?: JsonObject): JsonObject {
  if (schema === undefined) return { description };
  return {
    description,
    content: {
      'application/json': {
        schema,
      },
    },
  };
}

function errorResponse(description: string): JsonObject {
  return response(description, schemaRef('ErrorEnvelope'));
}

function securityMetadata(security: JsonObject[]): { security: JsonObject[] } {
  return { security };
}

/**
 * Builds the OpenAPI 3.1 contract from module Zod validators and DTO schemas
 * (docs/architecture.md §9.5).
 */
export function buildOpenApiDocument(): JsonObject {
  return {
    openapi: '3.1.0',
    info: {
      title: 'PixelMart API',
      version: '0.1.0',
      description:
        'Server API contract generated from Zod schemas. Covers authenticated carts, buyer-authorized order history and payment status, the public catalog, Admin product/category governance and Seller product management routes.',
    },
    tags: [
      { name: 'Categories', description: 'Public active category reads.' },
      { name: 'Catalog', description: 'Public product list, search, filter and detail.' },
      { name: 'Cart', description: 'Authenticated server-persisted shopping carts.' },
      { name: 'Checkout', description: 'Server-priced Stripe Checkout initiation.' },
      {
        name: 'Orders',
        description: 'Buyer-owned order snapshots, payment status and fulfillment state.',
      },
      { name: 'Analytics', description: 'Role-scoped dashboard analytics from verified marketplace records.' },
      {
        name: 'Downloads',
        description: 'Authenticated, entitlement-checked private product downloads.',
      },
      {
        name: 'Admin Products',
        description: 'Admin-only product moderation and publication decisions.',
      },
      {
        name: 'Admin Categories',
        description: 'Admin-only category governance.',
      },
      {
        name: 'Seller Products',
        description: 'Seller-owned product management and lifecycle actions.',
      },
      {
        name: 'Seller Categories',
        description: 'Seller-submitted custom product categories.',
      },
      {
        name: 'AI',
        description: 'Public AI-assisted catalog search with deterministic keyword fallback.',
      },
    ],
    paths: {
      '/api/v1/seller-applications/me': {
        get: { operationId: 'getSellerApplication', tags: ['Seller Applications'], summary: 'Read the authenticated buyer application and decision', ...securityMetadata([{ bearerAuth: [] }]), responses: { '200': response('Application state.', singleEnvelope('SellerApplication')), '401': errorResponse('Authentication required.'), '403': errorResponse('Buyer role required.') } },
        post: { operationId: 'submitSellerApplication', tags: ['Seller Applications'], summary: 'Submit or resubmit a seller application', ...securityMetadata([{ bearerAuth: [] }]), requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['businessName', 'experience', 'productTypes'], properties: { businessName: { type: 'string' }, experience: { type: 'string' }, productTypes: { type: 'array', items: { type: 'string' } } } } } } }, responses: { '201': response('Application submitted.', singleEnvelope('SellerApplication')), '409': errorResponse('A pending application exists or account role changed.') } },
      },
      '/api/v1/seller-applications/admin/applications': { get: { operationId: 'listSellerApplications', tags: ['Admin'], summary: 'List pending seller applications', ...securityMetadata([{ bearerAuth: [] }]), responses: { '200': response('Pending applications.', collectionEnvelope('SellerApplication')), '403': errorResponse('Admin role required.') } } },
      '/api/v1/seller-applications/admin/applications/{userId}/decision': { post: { operationId: 'decideSellerApplication', tags: ['Admin'], summary: 'Approve or reject a pending seller application', ...securityMetadata([{ bearerAuth: [] }]), parameters: [{ name: 'userId', in: 'path', required: true, schema: { type: 'string' } }], requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['decision'], properties: { decision: { type: 'string', enum: ['approved', 'rejected'] }, reason: { type: 'string', maxLength: 500 } } } } } }, responses: { '200': response('Decision recorded.', singleEnvelope('SellerApplication')), '409': errorResponse('Application is no longer pending.') } } },
      '/api/v1/seller/subscription/me': { get: { operationId: 'getSellerSubscription', tags: ['Seller Subscriptions'], summary: 'Read plan, usage and billing history', ...securityMetadata([{ bearerAuth: [] }]), responses: { '200': response('Seller subscription overview.', singleEnvelope('SellerSubscription')), '403': errorResponse('Seller role required.') } } },
      '/api/v1/seller/subscription/checkout': { post: { operationId: 'createSellerSubscriptionCheckout', tags: ['Seller Subscriptions'], summary: 'Create recurring Stripe Checkout session', ...securityMetadata([{ bearerAuth: [] }]), requestBody: { required: true, content: { 'application/json': { schema: { type: 'object', required: ['plan'], properties: { plan: { type: 'string', enum: ['pro', 'premium'] } } } } } }, responses: { '201': response('Checkout URL.', singleEnvelope('SellerCheckoutRedirect')), '503': errorResponse('Stripe plan Price ID is not configured.') } } },
      '/api/v1/seller/subscription/cancel': { post: { operationId: 'cancelSellerSubscription', tags: ['Seller Subscriptions'], summary: 'Cancel renewal at the current period end', ...securityMetadata([{ bearerAuth: [] }]), responses: { '200': response('Cancellation scheduled.', singleEnvelope('SellerSubscription')) } } },
      '/api/v1/seller/subscription/confirm': { post: { operationId: 'confirmSellerSubscription', tags: ['Seller Subscriptions'], summary: 'Verify a returned Stripe checkout session and activate the seller plan', ...securityMetadata([{ bearerAuth: [] }]), requestBody: { required: false, content: { 'application/json': { schema: { type: 'object', properties: { sessionId: { type: 'string', pattern: '^cs_[A-Za-z0-9_]+$' } } } } } }, responses: { '200': response('Seller subscription overview.', singleEnvelope('SellerSubscription')), '409': errorResponse('Checkout session does not match the pending subscription.'), '503': errorResponse('Stripe verification is temporarily unavailable.') } } },
      '/api/v1/categories': {
        get: {
          operationId: 'listPublicCategories',
          tags: ['Categories'],
          summary: 'List active categories',
          description:
            'Returns active, non-deleted categories sorted by name with collection pagination.',
          parameters: parametersFromObjectSchema(
            publicCategoryListQuerySchema,
            'query',
          ),
          responses: {
            '200': response(
              'Active categories.',
              collectionEnvelope('CategoryPublic'),
            ),
            '400': errorResponse('Invalid query parameters.'),
          },
        },
      },
      '/api/v1/products': {
        get: {
          operationId: 'listPublicProducts',
          tags: ['Catalog'],
          summary: 'List public products',
          description:
            'Matches q as a case-insensitive literal substring of product titles. Applies the shared public visibility predicate, combinable filters (AND), deterministic sorting and pagination. Unknown or inactive category slugs return an empty 200 page.',
          parameters: parametersFromObjectSchema(catalogListQuerySchema, 'query'),
          responses: {
            '200': response(
              'Public product cards.',
              collectionEnvelope('PublicProductCard'),
            ),
            '400': errorResponse('Invalid query parameters.'),
          },
        },
      },
      '/api/v1/products/{slug}': {
        get: {
          operationId: 'getPublicProductDetail',
          tags: ['Catalog'],
          summary: 'Get a public product by slug',
          description:
            'Returns the allowlisted public detail DTO. Non-public or missing products return 404. Optional valid credentials may add viewer ownership state for unblocked Buyers/Sellers; guests and blocked users receive viewer: null.',
          ...securityMetadata([{}, { bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(productSlugParamsSchema, 'path'),
          responses: {
            '200': response('Public product detail.', singleEnvelope('PublicProductDetail')),
            '400': errorResponse('Invalid product slug.'),
            '404': errorResponse('Product not found or not public.'),
          },
        },
      },
      '/api/v1/ai/catalog-search': {
        post: {
          operationId: 'searchCatalogWithAi',
          tags: ['AI'],
          summary: 'AI-assisted public catalog search',
          description:
            'Accepts a natural-language shopping query and uses the server-side AI provider to derive a strictly validated search plan (keywords, optional allowed category and price bounds). The plan executes through the shared public catalog visibility predicate. Public, no authentication required. When AI is unconfigured, unavailable, over the daily cap or returns an invalid plan, the endpoint returns the same public catalog keyword search with aiApplied:false and fallback:"keyword".',
          ...securityMetadata([{}, { bearerAuth: [] }]),
          requestBody: requestBody(catalogSearchBodySchema),
          responses: {
            '200': response(
              'Public product cards with AI search metadata.',
              {
                type: 'object',
                required: ['data', 'meta'],
                properties: {
                  data: {
                    type: 'array',
                    items: schemaRef('PublicProductCard'),
                  },
                  meta: schemaRef('CatalogSearchMeta'),
                },
              },
            ),
            '400': errorResponse('Invalid search query.'),
            '429': errorResponse('AI request rate limit exceeded.'),
          },
        },
      },
      '/api/v1/ai/listing-assistant': {
        post: {
          operationId: 'generateSellerListingDraft', tags: ['AI'], summary: 'Generate seller listing copy draft',
          description: 'Generates editable title, description, tags and an optional active category suggestion. Draft only; this endpoint never saves or publishes a product.',
          ...securityMetadata([{ bearerAuth: [] }]), requestBody: requestBody(listingAssistantBodySchema),
          responses: { '200': response('Generated listing draft.', { type: 'object', required: ['data'], properties: { data: schemaRef('ListingAssistantDraft') } }), '400': errorResponse('Invalid listing input.'), '401': errorResponse('Authentication required.'), '403': errorResponse('Seller role required.'), '429': errorResponse('AI request or usage limit exceeded.'), '503': errorResponse('AI provider unavailable.') },
        },
      },
      '/api/v1/cart': {
        get: {
          operationId: 'getCart',
          tags: ['Cart'],
          summary: 'Get the authenticated user cart',
          description:
            'Returns the caller-owned cart with live public product summaries, active entitlement state and database-derived indicative totals. Cart prices are not final checkout prices.',
          ...securityMetadata([{ bearerAuth: [] }]),
          responses: {
            '200': response('Current cart.', singleEnvelope('Cart')),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Buyer or Seller role required, or account blocked.'),
          },
        },
        delete: {
          operationId: 'clearCart',
          tags: ['Cart'],
          summary: 'Clear the authenticated user cart',
          ...securityMetadata([{ bearerAuth: [] }]),
          responses: {
            '200': response('Empty cart.', singleEnvelope('Cart')),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Buyer or Seller role required, or account blocked.'),
          },
        },
      },
      '/api/v1/cart/items/{productId}': {
        put: {
          operationId: 'addCartItem',
          tags: ['Cart'],
          summary: 'Add one published product to the cart',
          description:
            'Quantity is fixed at one. The server validates current product visibility and active ownership, stores only the product id and server timestamp, and enforces the 50-item limit atomically.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(cartProductIdParamsSchema, 'path'),
          requestBody: requestBody(addCartItemBodySchema),
          responses: {
            '200': response('Updated cart.', singleEnvelope('Cart')),
            '400': errorResponse('Invalid product id or quantity.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Buyer or Seller role required, or account blocked.'),
            '404': errorResponse('Product is missing or not publicly available.'),
            '409': errorResponse('Product is already owned or cart is full.'),
          },
        },
        delete: {
          operationId: 'removeCartItem',
          tags: ['Cart'],
          summary: 'Remove a product from the cart',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(cartProductIdParamsSchema, 'path'),
          responses: {
            '200': response('Updated cart.', singleEnvelope('Cart')),
            '400': errorResponse('Invalid product id.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Buyer or Seller role required, or account blocked.'),
          },
        },
      },
      '/api/v1/checkout/sessions': {
        post: {
          operationId: 'createCheckoutSession',
          tags: ['Checkout'],
          summary: 'Start a Stripe-hosted checkout',
          description:
            'Validates the caller-owned cart, reloads public products and active entitlements, snapshots database prices, and returns a pending Stripe Checkout Session. The client cannot provide prices, totals, currency, buyer ids, or redirect URLs. This endpoint never marks an order paid or clears the cart.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: false,
              schema: {
                type: 'string',
                pattern: '^[A-Za-z0-9._-]{16,128}$',
              },
            },
          ],
          requestBody: requestBody(checkoutBodySchema),
          responses: {
            '201': response('Pending checkout session created.', singleEnvelope('CheckoutSession')),
            '200': response('Existing pending checkout session reused.', singleEnvelope('CheckoutSession')),
            '400': errorResponse('Invalid cart or idempotency key.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Buyer or Seller role required, or account blocked.'),
            '404': errorResponse('A cart product is no longer publicly available.'),
            '409': errorResponse('Cart ownership, availability or checkout conflict.'),
            '503': errorResponse('Stripe is unavailable or not configured.'),
          },
        },
      },
      '/api/v1/orders/{id}/reconcile': {
        post: {
          operationId: 'reconcileOrderPayment',
          tags: ['Orders'],
          summary: 'Verify and reconcile a Stripe payment for an owned order',
          description:
            'Retrieves the stored Stripe Checkout Session from Stripe, verifies its order, buyer, amount and currency against the pending order, and idempotently fulfills, expires or leaves it pending. The optional sessionId from the browser return URL must match the stored session and never changes state on its own.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(orderIdParamsSchema, 'path'),
          requestBody: { ...requestBody(orderReconcileBodySchema), required: false },
          responses: {
            '200': response('Current order payment and fulfillment status.', singleEnvelope('OrderStatus')),
            '400': errorResponse('Invalid order id or reconcile request.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Buyer or Seller role required, or account blocked.'),
            '404': errorResponse('Order not found for the authenticated buyer.'),
            '409': errorResponse('Order has no matching Stripe checkout session or session details mismatch.'),
            '503': errorResponse('Stripe verification is unavailable or not configured.'),
          },
        },
      },
      '/api/v1/orders/{id}/payment-status': {
        get: {
          operationId: 'getOrderPaymentStatus',
          tags: ['Orders'],
          summary: 'Read the authenticated buyer’s payment and fulfillment status',
          description:
            'Returns live server-side payment and entitlement state for an order owned by the authenticated buyer. Browser return parameters never change payment state.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(orderIdParamsSchema, 'path'),
          responses: {
            '200': response('Current order payment and fulfillment status.', singleEnvelope('OrderStatus')),
            '400': errorResponse('Invalid order id.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Buyer or Seller role required, or account blocked.'),
            '404': errorResponse('Order not found for the authenticated buyer.'),
          },
        },
      },
      '/api/v1/orders': {
        get: {
          operationId: 'listBuyerOrders',
          tags: ['Orders'],
          summary: 'List the authenticated buyer’s orders',
          description:
            'Returns the authenticated buyer’s safe order snapshots, paginated and optionally filtered by order status. Product and price data comes from the order snapshot; private deliverable and payment-provider fields are never returned.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(orderListQuerySchema, 'query'),
          responses: {
            '200': response('Buyer-owned order history.', collectionEnvelope('Order')),
            '400': errorResponse('Invalid pagination or order status filter.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Buyer or Seller role required, or account blocked.'),
          },
        },
      },
      '/api/v1/orders/{id}': {
        get: {
          operationId: 'getBuyerOrder',
          tags: ['Orders'],
          summary: 'Read an owned order and its product snapshots',
          description:
            'Returns safe product, quantity, price, currency, total, payment and fulfillment fields for an order owned by the authenticated buyer.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(orderIdParamsSchema, 'path'),
          responses: {
            '200': response('Buyer-owned order details.', singleEnvelope('Order')),
            '400': errorResponse('Invalid order id.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Buyer or Seller role required, or account blocked.'),
            '404': errorResponse('Order not found for the authenticated buyer.'),
          },
        },
      },
      '/api/v1/analytics/buyer': {
        get: {
          operationId: 'getBuyerAnalytics', tags: ['Analytics'], summary: 'Read authenticated buyer analytics',
          description: 'Buyer-owned order status counts and spending from paid orders with a matching paid payment record. Revenue is bucketed by stored paidAt.',
          ...securityMetadata([{ bearerAuth: [] }]), parameters: parametersFromObjectSchema(analyticsRangeSchema, 'query'),
          responses: { '200': response('Buyer analytics.', { type: 'object', additionalProperties: true }), '400': errorResponse('Invalid analytics date range or interval.'), '401': errorResponse('Authentication required.'), '403': errorResponse('Buyer role required or account blocked.') },
        },
      },
      '/api/v1/analytics/seller': {
        get: {
          operationId: 'getSellerAnalytics', tags: ['Analytics'], summary: 'Read authenticated seller analytics',
          description: 'Seller product status counts and sales totals scoped to seller IDs in paid order snapshots and matching paid payment records.',
          ...securityMetadata([{ bearerAuth: [] }]), parameters: parametersFromObjectSchema(analyticsRangeSchema, 'query'),
          responses: { '200': response('Seller analytics.', { type: 'object', additionalProperties: true }), '400': errorResponse('Invalid analytics date range or interval.'), '401': errorResponse('Authentication required.'), '403': errorResponse('Seller role required or account blocked.') },
        },
      },
      '/api/v1/analytics/admin': {
        get: {
          operationId: 'getAdminAnalytics', tags: ['Analytics'], summary: 'Read platform analytics',
          description: 'Platform user roles, order statuses, product totals and verified revenue. Revenue requires a paid order and a matching paid payment record.',
          ...securityMetadata([{ bearerAuth: [] }]), parameters: parametersFromObjectSchema(analyticsRangeSchema, 'query'),
          responses: { '200': response('Admin analytics.', { type: 'object', additionalProperties: true }), '400': errorResponse('Invalid analytics date range or interval.'), '401': errorResponse('Authentication required.'), '403': errorResponse('Admin role required or account blocked.') },
        },
      },
      '/api/v1/downloads/{productId}': {
        get: {
          operationId: 'downloadEntitledProduct',
          tags: ['Downloads'],
          summary: 'Stream an entitled product deliverable',
          description:
            'Streams the approved deliverable version associated with the authenticated Buyer or Seller account’s active entitlement. Private storage keys and storage URLs are never returned.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(
            downloadProductIdParamsSchema,
            'path',
          ),
          responses: {
            '200': {
              description: 'Private product file streamed as an attachment.',
              headers: {
                'Content-Disposition': {
                  schema: { type: 'string' },
                  description: 'Safe attachment filename.',
                },
              },
              content: {
                'application/octet-stream': {
                  schema: { type: 'string', format: 'binary' },
                },
              },
            },
            '400': errorResponse('Invalid product id.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Buyer or Seller role required, or account blocked.'),
            '404': errorResponse('No valid paid entitlement or approved file exists.'),
            '429': errorResponse('Download rate limit exceeded.'),
            '503': errorResponse('Private storage is temporarily unavailable.'),
          },
        },
      },
      '/api/v1/seller/categories': {
        get: {
          operationId: 'searchSellerCategories',
          tags: ['Seller Categories'],
          summary: 'Search active categories available to the authenticated seller',
          description: 'Returns active category records matching a partial name or slug query. Search is scoped to existing shared category records and does not create categories.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(sellerCategoryListQuerySchema, 'query'),
          responses: {
            '200': response('Matching active seller categories.', collectionEnvelope('CategoryPublic')),
            '400': errorResponse('Invalid list query.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Seller role required or account blocked.'),
          },
        },
        post: {
          operationId: 'createSellerCategory',
          tags: ['Seller Categories'],
          summary: 'Submit a custom product category',
          description:
            'Creates an active category from a seller-supplied name and optional description. The slug is derived server-side with a unique suffix on collision; case-insensitive duplicate names return 409. Actor and audit fields are server-set, and the category appears in Admin category governance for review or moderation.',
          ...securityMetadata([{ bearerAuth: [] }]),
          requestBody: requestBody(createSellerCategoryBodySchema),
          responses: {
            '201': response('Created category.', singleEnvelope('CategoryPublic')),
            '400': errorResponse('Invalid category input.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Seller role required or account blocked.'),
            '409': errorResponse('A category with this name already exists.'),
          },
        },
      },
      '/api/v1/seller/products': {
        get: {
          operationId: 'listSellerProducts',
          tags: ['Seller Products'],
          summary: "List the authenticated seller's products",
          description:
            'Returns non-deleted products scoped to the current Seller, optionally filtered by status and title/slug query.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(sellerProductListQuerySchema, 'query'),
          responses: {
            '200': response('Seller-owned products.', collectionEnvelope('SellerProduct')),
            '400': errorResponse('Invalid list query.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Seller role required or account blocked.'),
          },
        },
        post: {
          operationId: 'createSellerProduct',
          tags: ['Seller Products'],
          summary: 'Create a product draft',
          description:
            'Creates an unpublished draft. Seller ownership, moderation state and the deployment currency are assigned by the server. Product submission requires an uploaded private deliverable.',
          ...securityMetadata([{ bearerAuth: [] }]),
          requestBody: requestBody(createSellerProductBodySchema),
          responses: {
            '201': response('Created product draft.', singleEnvelope('SellerProduct')),
            '400': errorResponse('Invalid product input or inactive category.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Seller role required or account blocked.'),
            '409': errorResponse('Product slug already exists.'),
          },
        },
      },
      '/api/v1/seller/products/{id}': {
        get: {
          operationId: 'getSellerProduct',
          tags: ['Seller Products'],
          summary: 'Get an owned product for editing',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(sellerProductIdParamsSchema, 'path'),
          responses: {
            '200': response('Seller product.', singleEnvelope('SellerProduct')),
            '400': errorResponse('Invalid product id.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Seller role required or account blocked.'),
            '404': errorResponse('Product not found.'),
          },
        },
        patch: {
          operationId: 'updateSellerProduct',
          tags: ['Seller Products'],
          summary: 'Update an owned product',
          description:
            'Updates only whitelisted listing fields. Editing an approved product moves it to pending review and hides it from the public catalog.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(sellerProductIdParamsSchema, 'path'),
          requestBody: requestBody(updateSellerProductBodySchema),
          responses: {
            '200': response('Updated seller product.', singleEnvelope('SellerProduct')),
            '400': errorResponse('Invalid product id or input.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Seller role required or account blocked.'),
            '404': errorResponse('Product not found.'),
            '409': errorResponse('Product state or slug conflict.'),
          },
        },
      },
      '/api/v1/seller/products/{id}/deliverable': {
        put: {
          operationId: 'uploadSellerProductDeliverable',
          tags: ['Seller Products'],
          summary: 'Upload a private deliverable for an owned product',
          description:
            'Accepts one validated file through the authenticated API. The server verifies ownership before parsing multipart data, stores the file privately under a generated key, and returns metadata without the key or storage path. Replacing an approved product deliverable moves the product back to review.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(sellerProductIdParamsSchema, 'path'),
          requestBody: {
            required: true,
            content: {
              'multipart/form-data': {
                schema: {
                  type: 'object',
                  required: ['file'],
                  additionalProperties: false,
                  properties: {
                    file: { type: 'string', format: 'binary' },
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Private deliverable stored.',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    required: ['data'],
                    properties: {
                      data: {
                        type: 'object',
                        required: ['deliverable', 'status', 'published'],
                        properties: {
                          deliverable: {
                            type: 'object',
                            required: ['originalFilename', 'mimeType', 'sizeBytes', 'uploadedAt'],
                            properties: {
                              originalFilename: { type: 'string' },
                              mimeType: { type: 'string' },
                              sizeBytes: { type: 'integer' },
                              uploadedAt: { type: 'string', format: 'date-time' },
                            },
                          },
                          status: {
                            type: 'string',
                            enum: ['draft', 'pending_review', 'approved', 'rejected', 'archived'],
                          },
                          published: { type: 'boolean' },
                        },
                      },
                    },
                  },
                },
              },
            },
            '400': errorResponse('Invalid, oversized or missing file.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Seller role required or account blocked.'),
            '404': errorResponse('Product not found.'),
            '409': errorResponse('Product cannot accept an upload in its current state.'),
            '429': errorResponse('Upload rate limit exceeded.'),
            '503': errorResponse('Private storage is unavailable.'),
          },
        },
      },
      '/api/v1/seller/products/{id}/submit': {
        post: {
          operationId: 'submitSellerProduct',
          tags: ['Seller Products'],
          summary: 'Submit an eligible product for review',
          description:
            'Moves an owned draft, rejected product or unpublished approved product to pending review. Requires an active category, preview image and private deliverable. Sellers cannot approve their own products.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(sellerProductIdParamsSchema, 'path'),
          requestBody: { ...requestBody(submitSellerProductBodySchema), required: false },
          responses: {
            '200': response('Product submitted for review.', singleEnvelope('SellerProduct')),
            '400': errorResponse('Invalid product id or submission prerequisites.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Seller role required or account blocked.'),
            '404': errorResponse('Product not found.'),
            '409': errorResponse('Product state or submission prerequisite conflict.'),
          },
        },
      },
      '/api/v1/seller/products/{id}/unpublish': {
        post: {
          operationId: 'unpublishSellerProduct',
          tags: ['Seller Products'],
          summary: 'Unpublish an owned product',
          description:
            'Unpublishes a currently published approved product without revoking existing buyer entitlements.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(sellerProductIdParamsSchema, 'path'),
          requestBody: { ...requestBody(unpublishSellerProductBodySchema), required: false },
          responses: {
            '200': response('Unpublished product.', singleEnvelope('SellerProduct')),
            '400': errorResponse('Invalid product id or reason.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Seller role required or account blocked.'),
            '404': errorResponse('Product not found.'),
            '409': errorResponse('Product is not currently published and approved.'),
          },
        },
      },
      '/api/v1/seller/products/{id}/archive': {
        post: {
          operationId: 'archiveSellerProduct',
          tags: ['Seller Products'],
          summary: 'Archive an owned product',
          description:
            'Archives a product without soft-deleting it or removing existing buyer entitlements.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(sellerProductIdParamsSchema, 'path'),
          requestBody: { ...requestBody(archiveSellerProductBodySchema), required: false },
          responses: {
            '200': response('Archived product.', singleEnvelope('SellerProduct')),
            '400': errorResponse('Invalid product id or reason.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Seller role required or account blocked.'),
            '404': errorResponse('Product not found.'),
            '409': errorResponse('Product is already archived.'),
          },
        },
      },
      '/api/v1/admin/products': {
        get: {
          operationId: 'listAdminProducts',
          tags: ['Admin Products'],
          summary: 'List products for moderation',
          description:
            'Lists non-deleted products with status, seller, category and title/slug filters. Seller and category fields are safe summaries; deliverable keys and version history are never returned.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(adminProductListQuerySchema, 'query'),
          responses: {
            '200': response('Admin moderation records.', collectionEnvelope('AdminProduct')),
            '400': errorResponse('Invalid moderation list query.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
          },
        },
      },
      '/api/v1/admin/products/{id}': {
        get: {
          operationId: 'getAdminProduct',
          tags: ['Admin Products'],
          summary: 'Get product moderation details',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(adminProductIdParamsSchema, 'path'),
          responses: {
            '200': response('Safe product and seller detail.', singleEnvelope('AdminProduct')),
            '400': errorResponse('Invalid product id.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
            '404': errorResponse('Product not found.'),
          },
        },
      },
      '/api/v1/admin/products/{id}/moderation': {
        post: {
          operationId: 'moderateAdminProduct',
          tags: ['Admin Products'],
          summary: 'Approve, reject or take down a product',
          description:
            'Requires a pending submission for approve/reject, or an approved product for takedown. Approval validates listing prerequisites, optionally reassigns the product to another active category via categoryId (approve only), publishes the product and appends a bounded version snapshot using the final category. Rejection/takedown reasons are required.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(adminProductIdParamsSchema, 'path'),
          requestBody: requestBody(productModerationBodySchema),
          responses: {
            '200': response('Moderation decision saved.', singleEnvelope('AdminProduct')),
            '400': errorResponse('Invalid product id or moderation request.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
            '404': errorResponse('Product not found.'),
            '409': errorResponse('Product state or approval prerequisite conflict.'),
          },
        },
      },
      '/api/v1/admin/products/{id}/moderation-assist': {
        post: {
          operationId: 'analyzeAdminProductModeration',
          tags: ['Admin Products'],
          summary: 'Get advisory AI listing review',
          description: 'Returns a read-only, advisory assessment of listing metadata. Requires the feature flag and an unblocked Admin. It never changes product or moderation state; the administrator must use the existing moderation endpoint to make a decision.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(adminProductIdParamsSchema, 'path'),
          responses: {
            '200': response('Advisory listing review.', singleEnvelope('ModerationAssistResult')),
            '400': errorResponse('Invalid product id.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
            '404': errorResponse('Product not found or feature unavailable.'),
            '429': errorResponse('AI request or usage limit exceeded.'),
            '503': errorResponse('AI provider unavailable.'),
          },
        },
      },
      '/api/v1/admin/categories': {
        get: {
          operationId: 'listAdminCategories',
          tags: ['Admin Categories'],
          summary: 'List categories (Admin)',
          description:
            'Lists non-deleted categories sorted by name with prefix search over name/slug and optional active filter. Requires an unblocked Admin session cookie or bearer JWT.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(
            adminCategoryListQuerySchema,
            'query',
          ),
          responses: {
            '200': response(
              'Admin category records.',
              collectionEnvelope('AdminCategory'),
            ),
            '400': errorResponse('Invalid query parameters.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
          },
        },
        post: {
          operationId: 'createCategory',
          tags: ['Admin Categories'],
          summary: 'Create a category',
          description:
            'Creates a category with a normalized globally unique slug. Actor and timestamps are server-set.',
          ...securityMetadata([{ bearerAuth: [] }]),
          requestBody: requestBody(createCategoryBodySchema),
          responses: {
            '201': response('Created category.', singleEnvelope('AdminCategory')),
            '400': errorResponse('Invalid category input.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
            '409': errorResponse('Duplicate category slug or name.'),
          },
        },
      },
      '/api/v1/admin/categories/{id}': {
        patch: {
          operationId: 'updateCategory',
          tags: ['Admin Categories'],
          summary: 'Update a category',
          description:
            'Updates whitelisted category fields. Setting active to false hides the category and its products through the public visibility predicate. Audit fields are server-set.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(categoryIdParamsSchema, 'path'),
          requestBody: requestBody(updateCategoryBodySchema),
          responses: {
            '200': response('Updated category.', singleEnvelope('AdminCategory')),
            '400': errorResponse('Invalid category id or input.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
            '404': errorResponse('Category not found.'),
            '409': errorResponse('Duplicate category slug or name.'),
          },
        },
        delete: {
          operationId: 'deleteCategory',
          tags: ['Admin Categories'],
          summary: 'Soft-delete a category',
          description:
            'Soft-deletes a category with active: false and audit fields. Refused with 409 CATEGORY_IN_USE when any product references the category, without writing.',
          ...securityMetadata([{ bearerAuth: [] }]),
          parameters: parametersFromObjectSchema(categoryIdParamsSchema, 'path'),
          requestBody: requestBody(deleteCategoryBodySchema),
          responses: {
            '204': response('Category soft-deleted; no response body.'),
            '400': errorResponse('Invalid category id or missing reason.'),
            '401': errorResponse('Authentication required.'),
            '403': errorResponse('Admin role required or account blocked.'),
            '404': errorResponse('Category not found.'),
            '409': errorResponse('Category is referenced by products.'),
          },
        },
      },
    },
    components: {
      schemas: {
        CategoryPublic: jsonSchema(categoryPublicSchema, 'output'),
        AdminCategory: jsonSchema(adminCategorySchema, 'output'),
        PreviewMedia: jsonSchema(previewMediaSchema, 'output'),
        PublicProductCard: jsonSchema(publicProductCardSchema, 'output'),
        PublicProductDetail: jsonSchema(publicProductDetailSchema, 'output'),
        Cart: jsonSchema(cartSchema, 'output'),
        CheckoutSession: jsonSchema(checkoutSessionSchema, 'output'),
        Order: jsonSchema(orderSchema, 'output'),
        OrderStatus: jsonSchema(orderStatusSchema, 'output'),
        SellerProduct: jsonSchema(sellerProductSchema, 'output'),
        SellerApplication: { type: 'object', properties: { status: { type: 'string', enum: ['NOT_APPLIED', 'PENDING', 'APPROVED', 'REJECTED'] }, application: { type: ['object', 'null'] } } },
        SellerSubscription: { type: 'object', properties: { plan: { type: 'string', enum: ['free', 'pro', 'premium'] }, status: { type: 'string' }, usage: { type: 'object' }, billingHistory: { type: 'array', items: { type: 'object' } } } },
        SellerCheckoutRedirect: { type: 'object', properties: { checkoutUrl: { type: ['string', 'null'], format: 'uri' } } },
        AdminProduct: jsonSchema(adminProductSchema, 'output'),
        CatalogSearchMeta: jsonSchema(catalogSearchMetaSchema, 'output'),
        ListingAssistantDraft: jsonSchema(listingAssistantOutputSchema, 'output'),
        ModerationAssistResult: jsonSchema(moderationAssistOutputSchema, 'output'),
        PaginationMeta: jsonSchema(paginationMetaSchema, 'output'),
        ErrorEnvelope: jsonSchema(errorEnvelopeSchema, 'output'),
      },
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
        },
      },
    },
  };
}
