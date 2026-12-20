import { ObjectId, type Db, type Document } from 'mongodb';
import { getPrivateStorage, type PrivateStorage } from '../../integrations/storage/private-storage.js';
import {
  findActiveProductEntitlement,
  findBuyerOrder,
  findBuyerPayment,
} from '../checkout/checkout.repository.js';
import { AppError } from '../../shared/errors.js';

interface ApprovedDeliverable {
  storageKey: string;
  originalFilename: string;
  sizeBytes: number;
}

interface ProductVersionRecord {
  version?: unknown;
  approvedBy?: unknown;
  approvedAt?: unknown;
  deliverable?: unknown;
}

interface DownloadProduct extends Document {
  _id: ObjectId;
  sellerId: ObjectId;
  versionHistory?: ProductVersionRecord[];
}

export interface ProductDownload {
  body: Awaited<ReturnType<PrivateStorage['open']>>['body'];
  filename: string;
  sizeBytes: number;
}

function unavailable(): AppError {
  return new AppError(404, 'NOT_FOUND', 'This product download is unavailable.');
}

function storageUnavailable(): AppError {
  return new AppError(
    503,
    'SERVICE_UNAVAILABLE',
    'The product download is temporarily unavailable.',
  );
}

function isApprovedDeliverable(
  value: unknown,
  sellerId: ObjectId,
  productId: ObjectId,
): value is ApprovedDeliverable {
  if (typeof value !== 'object' || value === null) return false;
  const deliverable = value as Partial<ApprovedDeliverable>;
  const parts =
    typeof deliverable.storageKey === 'string'
      ? deliverable.storageKey.split('/')
      : [];
  return (
    parts.length >= 4 &&
    parts[0] === 'deliverables' &&
    parts[1] === sellerId.toHexString() &&
    parts[2] === productId.toHexString() &&
    parts.every(
      (part) =>
        part !== '' &&
        part !== '.' &&
        part !== '..' &&
        !part.includes('\\'),
    ) &&
    typeof deliverable.originalFilename === 'string' &&
    deliverable.originalFilename.trim().length > 0 &&
    typeof deliverable.sizeBytes === 'number' &&
    Number.isSafeInteger(deliverable.sizeBytes) &&
    deliverable.sizeBytes > 0
  );
}

function safeFilename(filename: string): string {
  const cleaned = filename
    .replace(/[\\/\u0000-\u001f\u007f"]/g, '_')
    .trim();
  return cleaned === '' || cleaned === '.' || cleaned === '..'
    ? 'download'
    : cleaned;
}

function isMissingStorageObject(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const value = error as {
    code?: unknown;
    name?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  return (
    value.code === 'ENOENT' ||
    value.name === 'NoSuchKey' ||
    value.name === 'NotFound' ||
    value.$metadata?.httpStatusCode === 404
  );
}

export async function getProductDownload(
  db: Db,
  buyerId: ObjectId,
  productId: ObjectId,
  storage: PrivateStorage = getPrivateStorage(),
): Promise<ProductDownload> {
  const entitlement = await findActiveProductEntitlement(
    db,
    buyerId,
    productId,
  );
  if (
    entitlement === null ||
    !entitlement.buyerId.equals(buyerId) ||
    !entitlement.productId.equals(productId) ||
    !Number.isSafeInteger(entitlement.productVersion) ||
    entitlement.productVersion < 1
  ) {
    throw unavailable();
  }

  const [order, payment] = await Promise.all([
    findBuyerOrder(db, buyerId, entitlement.orderId),
    findBuyerPayment(db, buyerId, entitlement.orderId),
  ]);
  if (
    order === null ||
    order.status !== 'paid' ||
    payment === null ||
    payment.status !== 'paid' ||
    !payment.orderId.equals(order._id) ||
    !payment.buyerId.equals(buyerId)
  ) {
    throw unavailable();
  }

  const item = order.items.find(
    (candidate) =>
      candidate._id === entitlement.orderItemId.toHexString() &&
      candidate.productId === productId.toHexString() &&
      candidate.sellerId === entitlement.sellerId.toHexString() &&
      candidate.productVersion === entitlement.productVersion,
  );
  if (item === undefined) throw unavailable();

  const product = await db
    .collection<DownloadProduct>('products')
    .findOne(
      { _id: productId, sellerId: entitlement.sellerId },
      { projection: { _id: 1, sellerId: 1, versionHistory: 1 } },
    );
  const approvedVersion = product?.versionHistory?.find(
    (version) =>
      version.version === entitlement.productVersion &&
      version.approvedBy instanceof ObjectId &&
      version.approvedAt instanceof Date &&
      Number.isFinite(version.approvedAt.getTime()),
  );
  if (
    product === null ||
    !product.sellerId.equals(entitlement.sellerId) ||
    approvedVersion === undefined
  ) {
    throw unavailable();
  }
  const deliverable = approvedVersion.deliverable;
  if (!isApprovedDeliverable(deliverable, entitlement.sellerId, productId)) {
    throw unavailable();
  }

  let storedFile: Awaited<ReturnType<PrivateStorage['open']>>;
  try {
    storedFile = await storage.open(deliverable.storageKey);
  } catch (error) {
    if (isMissingStorageObject(error)) throw unavailable();
    throw storageUnavailable();
  }

  if (storedFile.sizeBytes !== deliverable.sizeBytes) {
    storedFile.body.destroy();
    throw unavailable();
  }

  return {
    body: storedFile.body,
    filename: safeFilename(deliverable.originalFilename),
    sizeBytes: storedFile.sizeBytes,
  };
}
