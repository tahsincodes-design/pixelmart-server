import { ObjectId } from 'mongodb';
import type { Db } from 'mongodb';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';
import type { AuthenticatedPrincipal } from '../auth/middleware.js';
import { findPublicProductsByIds } from '../catalog/catalog.repository.js';
import { toPublicProductCard } from '../catalog/catalog.dto.js';
import {
  addCartProduct,
  clearUserCart,
  findActiveEntitlementProductIds,
  findUserCart,
  removeCartProduct,
  userExists,
  type StoredCart,
} from './cart.repository.js';
import type { Cart, CartItem } from './cart.dto.js';

const MAX_CART_ITEMS = 50;

export interface CartService {
  get(principal: AuthenticatedPrincipal): Promise<Cart>;
  add(principal: AuthenticatedPrincipal, productId: string): Promise<Cart>;
  remove(principal: AuthenticatedPrincipal, productId: string): Promise<Cart>;
  clear(principal: AuthenticatedPrincipal): Promise<Cart>;
}

function getStoredItems(cart: StoredCart): NonNullable<StoredCart['items']> {
  return Array.isArray(cart.items)
    ? cart.items.filter(
        (item) =>
          item.productId instanceof ObjectId &&
          item.quantity === 1 &&
          item.addedAt instanceof Date,
      )
    : [];
}

export function createCartService(db: Db): CartService {
  async function composeCart(
    userId: ObjectId,
    cart: StoredCart | null,
  ): Promise<Cart> {
    const storedCart = cart ?? { items: [] };
    const storedItems = getStoredItems(storedCart);
    const productIds = storedItems.map((item) => item.productId);
    const [products, ownedProductIds] = await Promise.all([
      findPublicProductsByIds(db, productIds),
      findActiveEntitlementProductIds(db, userId, productIds),
    ]);
    const publicProducts = new Map(
      products.map((product) => [product._id.toHexString(), product]),
    );

    let subtotalMinor = 0;
    const items: CartItem[] = storedItems.map((item) => {
      const productId = item.productId.toHexString();
      const row = publicProducts.get(productId);
      const owned = ownedProductIds.has(productId);
      const purchasable = row !== undefined && !owned;
      if (purchasable && row.currency === env.marketplaceCurrency) {
        subtotalMinor += row.priceMinor;
      }

      return {
        productId,
        quantity: 1,
        addedAt: item.addedAt.toISOString(),
        product: row === undefined ? null : toPublicProductCard(row),
        purchasable: purchasable && row?.currency === env.marketplaceCurrency,
        owned,
        ...(!owned && row === undefined
          ? { unavailableReason: 'unavailable' as const }
          : owned
            ? { unavailableReason: 'already_owned' as const }
            : {}),
      };
    });

    return {
      items,
      itemCount: items.length,
      subtotalMinor,
      currency: env.marketplaceCurrency,
      updatedAt:
        storedCart.updatedAt instanceof Date
          ? storedCart.updatedAt.toISOString()
          : null,
    };
  }

  async function resolveUserId(principal: AuthenticatedPrincipal): Promise<ObjectId> {
    if (!ObjectId.isValid(principal.userId)) {
      throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
    }
    return new ObjectId(principal.userId);
  }

  async function get(principal: AuthenticatedPrincipal): Promise<Cart> {
    const userId = await resolveUserId(principal);
    const userCart = await findUserCart(db, userId);
    if (!(await userExists(db, userId))) {
      throw new AppError(404, 'NOT_FOUND', 'The requested cart was not found.');
    }
    return composeCart(userId, userCart);
  }

  async function add(
    principal: AuthenticatedPrincipal,
    productIdValue: string,
  ): Promise<Cart> {
    const userId = await resolveUserId(principal);
    const productId = new ObjectId(productIdValue);
    const rows = await findPublicProductsByIds(db, [productId]);
    const product = rows[0];
    if (product === undefined) {
      throw new AppError(404, 'NOT_FOUND', 'The requested product was not found.');
    }
    if (product.currency !== env.marketplaceCurrency) {
      throw new AppError(404, 'NOT_FOUND', 'The requested product was not found.');
    }
    const owned = await findActiveEntitlementProductIds(db, userId, [productId]);
    if (owned.has(productId.toHexString())) {
      throw new AppError(409, 'ALREADY_OWNED', 'You already own this product.');
    }

    const updatedCart = await addCartProduct(db, userId, productId, new Date());
    if (updatedCart === null) {
      if (!(await userExists(db, userId))) {
        throw new AppError(404, 'NOT_FOUND', 'The requested cart was not found.');
      }
      throw new AppError(
        409,
        'CONFLICT',
        `Your cart is full or changed. It can contain up to ${MAX_CART_ITEMS} products; refresh and try again.`,
      );
    }
    return composeCart(userId, updatedCart);
  }

  async function remove(
    principal: AuthenticatedPrincipal,
    productIdValue: string,
  ): Promise<Cart> {
    const userId = await resolveUserId(principal);
    const updatedCart = await removeCartProduct(
      db,
      userId,
      new ObjectId(productIdValue),
      new Date(),
    );
    if (updatedCart === null) {
      throw new AppError(404, 'NOT_FOUND', 'The requested cart was not found.');
    }
    return composeCart(userId, updatedCart);
  }

  async function clear(principal: AuthenticatedPrincipal): Promise<Cart> {
    const userId = await resolveUserId(principal);
    const updatedCart = await clearUserCart(db, userId, new Date());
    if (updatedCart === null) {
      throw new AppError(404, 'NOT_FOUND', 'The requested cart was not found.');
    }
    return composeCart(userId, updatedCart);
  }

  return { get, add, remove, clear };
}
