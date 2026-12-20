/**
 * Single source of truth for public catalog visibility (docs/decisions.md D-14).
 * A product is public only when it is approved, published, non-deleted, in an
 * active non-deleted category, and owned by an active, unblocked Seller.
 */
export const PUBLIC_PRODUCT_FILTER = {
  status: 'approved',
  published: true,
  deletedAt: null,
} as const;

export const PUBLIC_CATEGORY_FILTER = {
  active: true,
  deletedAt: null,
} as const;

export const PUBLIC_SELLER_FILTER = {
  role: 'seller',
  blocked: false,
  deletedAt: null,
} as const;

export interface ProductVisibilityState {
  status?: unknown;
  published?: unknown;
  deletedAt?: unknown;
}

export interface CategoryVisibilityState {
  active?: unknown;
  deletedAt?: unknown;
}

export interface SellerVisibilityState {
  role?: unknown;
  blocked?: unknown;
  deletedAt?: unknown;
}

export function buildPublicProductFilter(): {
  status: 'approved';
  published: true;
  deletedAt: null;
} {
  return { ...PUBLIC_PRODUCT_FILTER };
}

export function buildPublicCategoryFilter(): { active: true; deletedAt: null } {
  return { ...PUBLIC_CATEGORY_FILTER };
}

export function buildPublicSellerFilter(): {
  role: 'seller';
  blocked: false;
  deletedAt: null;
} {
  return { ...PUBLIC_SELLER_FILTER };
}

export function isPubliclyVisibleProduct(
  product: ProductVisibilityState,
  category: CategoryVisibilityState | null | undefined,
  seller: SellerVisibilityState | null | undefined,
): boolean {
  return (
    product.status === PUBLIC_PRODUCT_FILTER.status &&
    product.published === PUBLIC_PRODUCT_FILTER.published &&
    product.deletedAt === PUBLIC_PRODUCT_FILTER.deletedAt &&
    category != null &&
    category.active === PUBLIC_CATEGORY_FILTER.active &&
    category.deletedAt === PUBLIC_CATEGORY_FILTER.deletedAt &&
    seller != null &&
    seller.role === PUBLIC_SELLER_FILTER.role &&
    seller.blocked === PUBLIC_SELLER_FILTER.blocked &&
    seller.deletedAt === PUBLIC_SELLER_FILTER.deletedAt
  );
}
