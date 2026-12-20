import { ObjectId, type Db, type Document } from 'mongodb';

export interface StoredCartItem {
  productId: ObjectId;
  cartItemId?: ObjectId;
  quantity: 1;
  addedAt: Date;
}

interface StoredCart {
  items?: StoredCartItem[];
  updatedAt?: Date | null;
}

interface UserWithCart extends Document {
  cart?: StoredCart | null;
}

const USERS = 'users';

export async function findUserCart(
  db: Db,
  userId: ObjectId,
): Promise<StoredCart | null> {
  const user = await db.collection<UserWithCart>(USERS).findOne(
    { _id: userId },
    { projection: { _id: 0, cart: 1 } },
  );
  return user?.cart ?? null;
}

export async function addCartProduct(
  db: Db,
  userId: ObjectId,
  productId: ObjectId,
  addedAt: Date,
): Promise<StoredCart | null> {
  const collection = db.collection<UserWithCart>(USERS);
  const updated = await collection.findOneAndUpdate(
    {
      _id: userId,
      role: { $in: ['buyer', 'seller'] },
      blocked: false,
      deletedAt: null,
      $or: [
        { 'cart.items.productId': productId },
        {
          $expr: {
            $lt: [{ $size: { $ifNull: ['$cart.items', []] } }, 50],
          },
        },
      ],
    },
    [
      {
        $set: {
          cart: {
            $mergeObjects: [
              { $ifNull: ['$cart', {}] },
              {
                items: {
                  $cond: [
                    {
                      $in: [
                        productId,
                        { $ifNull: ['$cart.items.productId', []] },
                      ],
                    },
                    { $ifNull: ['$cart.items', []] },
                    {
                      $concatArrays: [
                        { $ifNull: ['$cart.items', []] },
                        [{ productId, cartItemId: new ObjectId(), quantity: 1, addedAt }],
                      ],
                    },
                  ],
                },
                updatedAt: {
                  $cond: [
                    {
                      $in: [
                        productId,
                        { $ifNull: ['$cart.items.productId', []] },
                      ],
                    },
                    '$cart.updatedAt',
                    addedAt,
                  ],
                },
              },
            ],
          },
          updatedAt: {
            $cond: [
              {
                $in: [
                  productId,
                  { $ifNull: ['$cart.items.productId', []] },
                ],
              },
              '$updatedAt',
              addedAt,
            ],
          },
        },
      },
    ],
    { returnDocument: 'after' },
  );
  return updated?.cart ?? null;
}

export async function removeCartProduct(
  db: Db,
  userId: ObjectId,
  productId: ObjectId,
  updatedAt: Date,
): Promise<StoredCart | null> {
  const updated = await db.collection<UserWithCart>(USERS).findOneAndUpdate(
    { _id: userId, role: { $in: ['buyer', 'seller'] }, blocked: false, deletedAt: null },
    [
      {
        $set: {
          cart: {
            $mergeObjects: [
              { $ifNull: ['$cart', {}] },
              {
                items: {
                  $filter: {
                    input: { $ifNull: ['$cart.items', []] },
                    as: 'item',
                    cond: { $ne: ['$$item.productId', productId] },
                  },
                },
                updatedAt: {
                  $cond: [
                    {
                      $in: [
                        productId,
                        { $ifNull: ['$cart.items.productId', []] },
                      ],
                    },
                    '$cart.updatedAt',
                    updatedAt,
                  ],
                },
              },
            ],
          },
          updatedAt: {
            $cond: [
              {
                $in: [
                  productId,
                  { $ifNull: ['$cart.items.productId', []] },
                ],
              },
              '$updatedAt',
              updatedAt,
            ],
          },
        },
      },
    ],
    { returnDocument: 'after' },
  );
  return updated?.cart ?? null;
}

export async function clearUserCart(
  db: Db,
  userId: ObjectId,
  updatedAt: Date,
): Promise<StoredCart | null> {
  const updated = await db.collection<UserWithCart>(USERS).findOneAndUpdate(
    { _id: userId, role: { $in: ['buyer', 'seller'] }, blocked: false, deletedAt: null },
    [
      {
        $set: {
          cart: {
            $mergeObjects: [
              { $ifNull: ['$cart', {}] },
              {
                items: [],
                updatedAt: {
                  $cond: [
                    {
                      $gt: [
                        { $size: { $ifNull: ['$cart.items', []] } },
                        0,
                      ],
                    },
                    updatedAt,
                    '$cart.updatedAt',
                  ],
                },
              },
            ],
          },
          updatedAt: {
            $cond: [
              {
                $gt: [
                  { $size: { $ifNull: ['$cart.items', []] } },
                  0,
                ],
              },
              updatedAt,
              '$updatedAt',
            ],
          },
        },
      },
    ],
    { returnDocument: 'after' },
  );
  return updated?.cart ?? null;
}

export async function userExists(db: Db, userId: ObjectId): Promise<boolean> {
  const user = await db.collection(USERS).findOne(
    { _id: userId },
    { projection: { _id: 1 } },
  );
  return user !== null;
}

export async function findActiveEntitlementProductIds(
  db: Db,
  userId: ObjectId,
  productIds: ObjectId[],
): Promise<Set<string>> {
  if (productIds.length === 0) return new Set();
  const entitlements = await db
    .collection<{ productId: ObjectId }>('entitlements')
    .find(
      { buyerId: userId, productId: { $in: productIds }, status: 'active' },
      { projection: { _id: 0, productId: 1 } },
    )
    .toArray();
  return new Set(entitlements.map(({ productId }) => productId.toHexString()));
}

export type { StoredCart };
