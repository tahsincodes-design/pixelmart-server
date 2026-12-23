import { ObjectId, type Db } from 'mongodb';
import { AppError } from '../../shared/errors.js';
import {
  buildPaginationMeta,
  emptyPage,
  type PaginatedResult,
} from '../../shared/http.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import {
  toPublicProductCard,
  toPublicProductDetail,
  type PublicProductCard,
  type PublicProductDetail,
} from './catalog.dto.js';
import {
  aggregatePublicProducts,
  findPublicCategoryIdBySlug,
  findPublicProductBySlug,
  findRelatedPublicProducts,
  hasActiveEntitlement,
} from './catalog.repository.js';
import type { CatalogListQuery } from './catalog.validator.js';

export interface CatalogService {
  listPublicProducts(query: CatalogListQuery, principal?: AuthenticatedPrincipal): Promise<PaginatedResult<PublicProductCard>>;
  getPublicProductDetail(
    slug: string,
    principal?: AuthenticatedPrincipal,
  ): Promise<PublicProductDetail>;
  getRecommendations(slug: string, principal?: AuthenticatedPrincipal): Promise<PublicProductCard[]>;
}

function isViewerEligible(
  principal: AuthenticatedPrincipal | undefined,
): principal is AuthenticatedPrincipal {
  return (
    principal !== undefined &&
    !principal.blocked &&
    (principal.role === 'buyer' || principal.role === 'seller')
  );
}

export function createCatalogService(db: Db): CatalogService {
  return {
    async listPublicProducts(query, principal) {
      let categoryId: ObjectId | undefined;
      if (query.category !== undefined) {
        const resolved = await findPublicCategoryIdBySlug(db, query.category);
        if (resolved === null) {
          return emptyPage(query.page, query.limit);
        }
        categoryId = resolved;
      }

      const { rows, total } = await aggregatePublicProducts(db, {
        ...(principal?.role === 'seller' && !principal.blocked
          ? { sellerId: new ObjectId(principal.userId) }
          : {}),
        ...(query.q !== undefined ? { keyword: query.q } : {}),
        ...(query.q !== undefined ? { keywordMode: 'substring' as const } : {}),
        ...(categoryId !== undefined ? { categoryId } : {}),
        ...(query.minPriceMinor !== undefined
          ? { minPriceMinor: query.minPriceMinor }
          : {}),
        ...(query.maxPriceMinor !== undefined
          ? { maxPriceMinor: query.maxPriceMinor }
          : {}),
        sort: query.sort,
        skip: (query.page - 1) * query.limit,
        limit: query.limit,
      });

      return {
        data: rows.map(toPublicProductCard),
        meta: buildPaginationMeta(query.page, query.limit, total),
      };
    },

    async getPublicProductDetail(slug, principal) {
      const sellerId = principal?.role === 'seller' && !principal.blocked
        ? new ObjectId(principal.userId)
        : undefined;
      const row = await findPublicProductBySlug(db, slug, sellerId);
      if (row === null) {
        throw new AppError(404, 'NOT_FOUND', 'The requested product was not found.');
      }

      let viewer: { owned: boolean } | null = null;
      if (isViewerEligible(principal)) {
        const owned = await hasActiveEntitlement(
          db,
          new ObjectId(principal.userId),
          row._id,
        );
        viewer = { owned };
      }

      return toPublicProductDetail(row, viewer);
    },

    async getRecommendations(slug, principal) {
      const sellerId = principal?.role === 'seller' && !principal.blocked
        ? new ObjectId(principal.userId)
        : undefined;
      const source = await findPublicProductBySlug(db, slug, sellerId);
      if (source === null) throw new AppError(404, 'NOT_FOUND', 'The requested product was not found.');
      const rows = await findRelatedPublicProducts(db, source, 8, sellerId);
      const seen = new Set<string>();
      return rows.filter((row) => {
        const id = row._id.toHexString();
        if (id === source._id.toHexString() || seen.has(id)) return false;
        seen.add(id);
        return true;
      }).slice(0, 8).map(toPublicProductCard);
    },
  };
}
