import { Router, type RequestHandler } from 'express';
import type { Db } from 'mongodb';
import { env } from '../config/env.js';
import { getDatabase } from '../db/mongo.js';
import { verifyAdmin, verifyToken } from '../modules/auth/middleware.js';
import {
  createCategoriesAdminRouter,
  createCategoriesPublicRouter,
  createCategoriesSellerRouter,
} from '../modules/categories/categories.routes.js';
import { createCategoriesService } from '../modules/categories/categories.service.js';
import { createCatalogRouter } from '../modules/catalog/catalog.routes.js';
import { createCatalogService } from '../modules/catalog/catalog.service.js';
import { createCartRouter } from '../modules/cart/cart.routes.js';
import { createCartService } from '../modules/cart/cart.service.js';
import { createCheckoutRouter } from '../modules/checkout/checkout.routes.js';
import { createCheckoutService } from '../modules/checkout/checkout.service.js';
import { createOrdersRouter } from '../modules/orders/orders.routes.js';
import { createDownloadsRouter } from '../modules/downloads/downloads.routes.js';
import { createAiPublicRouter } from '../modules/ai/ai.routes.js';
import { createCatalogSearchService } from '../modules/ai/capabilities/catalog-search.service.js';
import { createAiProvider, type AiProvider } from '../modules/ai/provider.js';
import { createModerationAssistService } from '../modules/ai/capabilities/moderation-assist.service.js';
import { isAiModerationAssistEnabled, featureFlags } from '../config/features.js';
import { aiRateLimit } from '../modules/ai/ai-rate-limit.middleware.js';
import { createAdminProductsRouter } from '../modules/admin-products/admin-products.routes.js';
import { createAdminProductsService } from '../modules/admin-products/admin-products.service.js';
import { createSellerProductsRouter } from '../modules/seller-products/seller-products.routes.js';
import { createSellerProductsService } from '../modules/seller-products/seller-products.service.js';
import { buildOpenApiDocument } from '../openapi.js';
import { setNoStore } from '../shared/http.js';
import { createAnalyticsRouter } from '../modules/analytics/analytics.routes.js';
import { createSellerApplicationsRouter } from '../modules/seller-applications/seller-applications.routes.js';
import { createSubscriptionsRouter } from '../modules/subscriptions/subscriptions.routes.js';

export interface ApiV1RouterDependencies {
  getDatabase?: () => Db;
  optionalViewer?: RequestHandler;
}

/**
 * Versioned REST API router mounted at /api/v1.
 * Operational probes live outside this router at GET /healthz and GET /readyz.
 * Role gates are applied at these mount points so a missing gate is visible here.
 */
export function createApiV1Router(dependencies: ApiV1RouterDependencies = {}): Router {
  const resolveDatabase = dependencies.getDatabase ?? getDatabase;
  const getCategoriesService = () => createCategoriesService(resolveDatabase());
  const getCatalogService = () => createCatalogService(resolveDatabase());
  const getCartService = () => createCartService(resolveDatabase());
  const getCheckoutService = () => createCheckoutService(resolveDatabase());
  const getAdminProductsService = () => createAdminProductsService(resolveDatabase());
  const getSellerProductsService = () =>
    createSellerProductsService(resolveDatabase());

  // Provider selection is env-only and lazy so AI being unconfigured or
  // misconfigured never affects startup or non-AI routes.
  let aiProviderResolved = false;
  let aiProvider: AiProvider | null = null;
  const getAiProvider = (): AiProvider | null => {
    if (!aiProviderResolved) {
      aiProviderResolved = true;
      try {
        aiProvider = createAiProvider(env);
      } catch {
        aiProvider = null;
      }
    }
    return aiProvider;
  };
  const getCatalogSearchService = () =>
    createCatalogSearchService(resolveDatabase(), { provider: getAiProvider() });

  const router = Router();

  // Read-only generated contract in non-production (docs/architecture.md §9.5).
  if (!env.isProduction) {
    router.get('/openapi.json', (_req, res) => {
      setNoStore(res);
      res.status(200).json(buildOpenApiDocument());
    });
  }

  // Public reads: no authentication; the catalog uses the shared public predicate.
  router.use('/categories', createCategoriesPublicRouter(getCategoriesService));
  router.use(
    '/products',
    createCatalogRouter(getCatalogService, dependencies.optionalViewer),
  );
  // CAP-1 public AI catalog search: public, rate-limited, keyword-fallback safe.
  router.use(
    '/ai',
    createAiPublicRouter(getCatalogSearchService, {
      getDatabase: resolveDatabase,
      getProvider: getAiProvider,
      ...(dependencies.optionalViewer !== undefined
        ? { optionalViewer: dependencies.optionalViewer }
        : {}),
    }),
  );
  router.use('/cart', createCartRouter(getCartService));
  router.use('/checkout', createCheckoutRouter(getCheckoutService));
  router.use('/orders', createOrdersRouter({ getDatabase: resolveDatabase }));
  router.use('/analytics', createAnalyticsRouter({ getDatabase: resolveDatabase }));
  router.use('/seller-applications', createSellerApplicationsRouter(resolveDatabase));
  router.use('/seller/subscription', createSubscriptionsRouter(resolveDatabase));
  router.use('/downloads', createDownloadsRouter({ getDatabase: resolveDatabase }));
  router.use(
    '/seller/products',
    createSellerProductsRouter(getSellerProductsService),
  );
  router.use(
    '/seller/categories',
    createCategoriesSellerRouter(getCategoriesService),
  );

  // Admin category governance: authenticated, unblocked Admin only.
  router.use(
    '/admin/products',
    verifyToken(),
    verifyAdmin,
    createAdminProductsRouter(
      getAdminProductsService,
      isAiModerationAssistEnabled(featureFlags)
        ? (principal, productId) => createModerationAssistService(resolveDatabase(), getAiProvider()).analyze(principal, productId)
        : undefined,
      isAiModerationAssistEnabled(featureFlags) ? aiRateLimit() : undefined,
    ),
  );
  router.use(
    '/admin/categories',
    verifyToken(),
    verifyAdmin,
    createCategoriesAdminRouter(getCategoriesService),
  );

  return router;
}

export const apiV1Router: Router = createApiV1Router();
