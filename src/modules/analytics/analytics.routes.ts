import { Router, type RequestHandler } from 'express';
import { ObjectId, type Db, type Document } from 'mongodb';
import { z } from 'zod';
import { getDatabase } from '../../db/mongo.js';
import { validateRequest, validated } from '../../middleware/validate.js';
import { AppError } from '../../shared/errors.js';
import { setNoStore } from '../../shared/http.js';
import { verifyAdmin, verifyBuyerOnly, verifySeller, verifyToken } from '../auth/middleware.js';

export const analyticsRangeSchema = z.strictObject({
  from: z.string().datetime({ offset: true }).optional(),
  to: z.string().datetime({ offset: true }).optional(),
  interval: z.enum(['day', 'week', 'month', 'year']).default('month'),
}).refine((value) => value.from === undefined || value.to === undefined || Date.parse(value.from) < Date.parse(value.to), {
  message: 'The start date must be before the end date.',
});
type RangeQuery = z.infer<typeof analyticsRangeSchema>;
type Revenue = { currency: string; amountMinor: number };
type Distribution = { label: string; count: number };
type TrendPoint = { period: string; orderCount: number; revenue: Revenue[] };

function dateBounds(query: RangeQuery, now: Date): { from: Date; to: Date } {
  const to = query.to === undefined ? now : new Date(query.to);
  const from = query.from === undefined ? new Date(to.getTime() - 365 * 86_400_000) : new Date(query.from);
  if (to.getTime() - from.getTime() > 5 * 366 * 86_400_000) {
    throw new AppError(400, 'INVALID_INPUT', 'Analytics date ranges cannot exceed five years.');
  }
  return { from, to };
}

function periodExpression(interval: RangeQuery['interval'], field = '$paidAt'): Document {
  return { $dateTrunc: { date: field, unit: interval, ...(interval === 'week' ? { startOfWeek: 'monday' } : {}), timezone: 'UTC' } };
}

async function groupedRevenue(rows: Array<{ _id: string; amountMinor: number }>): Promise<Revenue[]> {
  return rows.filter((row) => /^[A-Z]{3}$/.test(row._id) && Number.isSafeInteger(row.amountMinor)).map((row) => ({ currency: row._id, amountMinor: row.amountMinor }));
}

async function paidOrderLookup(): Promise<Document[]> {
  return [
    { $lookup: { from: 'payments', let: { id: '$_id', buyer: '$buyerId' }, pipeline: [{ $match: { $expr: { $and: [{ $eq: ['$orderId', '$$id'] }, { $eq: ['$buyerId', '$$buyer'] }, { $eq: ['$status', 'paid'] }] } } }, { $project: { _id: 1, currency: 1, amountMinor: 1 } }], as: 'verifiedPayment' } },
    { $match: { status: 'paid', 'verifiedPayment.0': { $exists: true } } },
    { $set: { verifiedPayment: { $first: '$verifiedPayment' } } },
  ];
}

export async function getBuyerAnalytics(db: Db, buyerId: ObjectId, query: RangeQuery, now = new Date()) {
  const { from, to } = dateBounds(query, now);
  const match = { buyerId, createdAt: { $gte: from, $lt: to } };
  const [distributionRows, revenueRows, trendRows] = await Promise.all([
    db.collection('orders').aggregate<{ _id: string; count: number }>([{ $match: match }, { $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
    db.collection('orders').aggregate<{ _id: string; amountMinor: number }>([{ $match: { buyerId, paidAt: { $gte: from, $lt: to } } }, ...await paidOrderLookup(), { $group: { _id: '$verifiedPayment.currency', amountMinor: { $sum: '$verifiedPayment.amountMinor' } } }]).toArray(),
    db.collection('orders').aggregate<{ _id: { period: Date; currency: string }; amountMinor: number; orderCount: number }>([{ $match: { buyerId, paidAt: { $gte: from, $lt: to } } }, ...await paidOrderLookup(), { $group: { _id: { period: periodExpression(query.interval), currency: '$verifiedPayment.currency' }, amountMinor: { $sum: '$verifiedPayment.amountMinor' }, orderCount: { $sum: 1 } } }, { $sort: { '_id.period': 1 } }]).toArray(),
  ]);
  const labels: Record<string, string> = { pending: 'Pending', paid: 'Paid', failed: 'Failed', expired: 'Expired' };
  const distribution = distributionRows.filter((row) => labels[row._id] !== undefined).map((row) => ({ label: labels[row._id]!, count: row.count }));
  const byPeriod = new Map<string, TrendPoint>();
  for (const row of trendRows) {
    const period = row._id.period.toISOString();
    const point = byPeriod.get(period) ?? { period, orderCount: 0, revenue: [] };
    point.orderCount += row.orderCount;
    point.revenue.push({ currency: row._id.currency, amountMinor: row.amountMinor });
    byPeriod.set(period, point);
  }
  return { role: 'buyer' as const, range: { from: from.toISOString(), to: to.toISOString(), interval: query.interval }, summary: { totalOrders: distributionRows.reduce((sum, row) => sum + row.count, 0), completedOrders: trendRows.reduce((sum, row) => sum + row.orderCount, 0), pendingOrders: distributionRows.find((row) => row._id === 'pending')?.count ?? 0, verifiedRevenue: await groupedRevenue(revenueRows) }, distribution, trend: [...byPeriod.values()] };
}

export async function getSellerAnalytics(db: Db, sellerId: ObjectId, query: RangeQuery, now = new Date()) {
  const { from, to } = dateBounds(query, now);
  const [products, sales] = await Promise.all([
    db.collection('products').aggregate<{ _id: { status: string; published: boolean }; count: number }>([{ $match: { sellerId, deletedAt: null } }, { $group: { _id: { status: '$status', published: '$published' }, count: { $sum: 1 } } }]).toArray(),
    db.collection('orders').aggregate<{ _id: { period: Date; currency: string }; amountMinor: number; orderCount: number }>([
      { $match: { status: 'paid', paidAt: { $gte: from, $lt: to } } },
      ...await paidOrderLookup(),
      { $unwind: '$items' },
      { $match: { 'items.sellerId': sellerId.toHexString() } },
      { $group: { _id: { period: periodExpression(query.interval), currency: '$items.currency', orderId: '$_id' }, amountMinor: { $sum: '$items.lineTotalMinor' } } },
      { $group: { _id: { period: '$_id.period', currency: '$_id.currency' }, amountMinor: { $sum: '$amountMinor' }, orderCount: { $sum: 1 } } },
      { $sort: { '_id.period': 1 } },
    ]).toArray(),
  ]);
  const labels: Record<string, string> = { draft: 'Draft', pending_review: 'In review', approved: 'Approved', rejected: 'Rejected', archived: 'Archived' };
  const statusCounts = new Map<string, number>();
  for (const row of products) statusCounts.set(row._id.status, (statusCounts.get(row._id.status) ?? 0) + row.count);
  const distribution: Distribution[] = [...statusCounts].filter(([status]) => labels[status] !== undefined).map(([status, count]) => ({ label: labels[status]!, count }));
  const byPeriod = new Map<string, TrendPoint>();
  for (const row of sales) {
    const period = row._id.period.toISOString();
    const point = byPeriod.get(period) ?? { period, orderCount: 0, revenue: [] };
    point.orderCount += row.orderCount;
    point.revenue.push({ currency: row._id.currency, amountMinor: row.amountMinor });
    byPeriod.set(period, point);
  }
  const revenueByCurrency = new Map<string, number>();
  for (const point of byPeriod.values()) for (const item of point.revenue) revenueByCurrency.set(item.currency, (revenueByCurrency.get(item.currency) ?? 0) + item.amountMinor);
  return { role: 'seller' as const, range: { from: from.toISOString(), to: to.toISOString(), interval: query.interval }, summary: { totalProducts: products.reduce((sum, row) => sum + row.count, 0), activeProducts: products.filter((row) => row._id.status === 'approved' && row._id.published).reduce((sum, row) => sum + row.count, 0), orders: [...byPeriod.values()].reduce((sum, point) => sum + point.orderCount, 0), verifiedRevenue: [...revenueByCurrency].map(([currency, amountMinor]) => ({ currency, amountMinor })) }, distribution, trend: [...byPeriod.values()] };
}

export async function getAdminAnalytics(db: Db, query: RangeQuery, now = new Date()) {
  const { from, to } = dateBounds(query, now);
  const [roles, products, statuses, revenue, orderTrend, revenueTrend, userGrowth, applicationTrend, productTrend, subscriptionPlans, subscriptionState] = await Promise.all([
    db.collection('users').aggregate<{ _id: string; count: number }>([{ $match: { blocked: { $ne: true }, deletedAt: null, role: { $in: ['buyer', 'seller', 'admin'] } } }, { $group: { _id: '$role', count: { $sum: 1 } } }]).toArray(),
    db.collection('products').countDocuments({ deletedAt: null }),
    db.collection('orders').aggregate<{ _id: string; count: number }>([{ $match: { createdAt: { $gte: from, $lt: to } } }, { $group: { _id: '$status', count: { $sum: 1 } } }]).toArray(),
    db.collection('orders').aggregate<{ _id: string; amountMinor: number }>([{ $match: { paidAt: { $gte: from, $lt: to } } }, ...await paidOrderLookup(), { $group: { _id: '$verifiedPayment.currency', amountMinor: { $sum: '$verifiedPayment.amountMinor' } } }]).toArray(),
    db.collection('orders').aggregate<{ _id: Date; orderCount: number }>([{ $match: { createdAt: { $gte: from, $lt: to } } }, { $group: { _id: periodExpression(query.interval, '$createdAt'), orderCount: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
    db.collection('orders').aggregate<{ _id: { period: Date; currency: string }; amountMinor: number }>([{ $match: { paidAt: { $gte: from, $lt: to } } }, ...await paidOrderLookup(), { $group: { _id: { period: periodExpression(query.interval), currency: '$verifiedPayment.currency' }, amountMinor: { $sum: '$verifiedPayment.amountMinor' } } }, { $sort: { '_id.period': 1 } }]).toArray(),
    db.collection('users').aggregate<{ _id: Date; count: number }>([{ $match: { blocked: { $ne: true }, deletedAt: null, role: { $in: ['buyer', 'seller', 'admin'] }, createdAt: { $gte: from, $lt: to } } }, { $group: { _id: periodExpression(query.interval, '$createdAt'), count: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
    db.collection('users').aggregate<{ _id: Date; count: number }>([{ $match: { 'sellerApplication.submittedAt': { $gte: from, $lt: to } } }, { $group: { _id: periodExpression(query.interval, '$sellerApplication.submittedAt'), count: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
    db.collection('products').aggregate<{ _id: Date; count: number }>([{ $match: { deletedAt: null, createdAt: { $gte: from, $lt: to } } }, { $group: { _id: periodExpression(query.interval, '$createdAt'), count: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
    db.collection('seller_subscriptions').aggregate<{ _id: string; count: number }>([{ $group: { _id: '$plan', count: { $sum: 1 } } }]).toArray(),
    db.collection('seller_subscriptions').aggregate<{ _id: string; count: number }>([{ $group: { _id: { $cond: [{ $and: [{ $eq: ['$status', 'active'] }, { $gt: ['$currentPeriodEnd', now] }] }, 'active', 'expired'] }, count: { $sum: 1 } } }]).toArray(),
  ]);
  const roleLabels: Record<string, string> = { buyer: 'Buyers', seller: 'Sellers', admin: 'Admins' };
  const distribution = roles.filter((row) => roleLabels[row._id] !== undefined).map((row) => ({ label: roleLabels[row._id]!, count: row.count }));
  const byPeriod = new Map<string, TrendPoint>();
  for (const row of orderTrend) {
    const period = row._id.toISOString();
    byPeriod.set(period, { period, orderCount: row.orderCount, revenue: [] });
  }
  for (const row of revenueTrend) {
    const period = row._id.period.toISOString();
    const point = byPeriod.get(period) ?? { period, orderCount: 0, revenue: [] };
    point.revenue.push({ currency: row._id.currency, amountMinor: row.amountMinor });
    byPeriod.set(period, point);
  }
  const series = (rows: Array<{ _id: Date; count: number }>) => rows.map((row) => ({ period: row._id.toISOString(), count: row.count }));
  return { role: 'admin' as const, range: { from: from.toISOString(), to: to.toISOString(), interval: query.interval }, summary: { users: distribution.reduce((sum, row) => sum + row.count, 0), buyers: roles.find((row) => row._id === 'buyer')?.count ?? 0, sellers: roles.find((row) => row._id === 'seller')?.count ?? 0, products, orders: statuses.reduce((sum, row) => sum + row.count, 0), verifiedRevenue: await groupedRevenue(revenue), newSellerApplications: applicationTrend.reduce((sum, row) => sum + row.count, 0), activeSubscriptions: subscriptionState.find((row) => row._id === 'active')?.count ?? 0, expiredSubscriptions: subscriptionState.find((row) => row._id === 'expired')?.count ?? 0 }, distribution: statuses.filter((row) => ['pending', 'paid', 'failed', 'expired'].includes(row._id)).map((row) => ({ label: row._id, count: row.count })), trend: [...byPeriod.values()], adminAnalytics: { userGrowth: series(userGrowth), sellerApplications: series(applicationTrend), productCreation: series(productTrend), subscriptionsByPlan: subscriptionPlans.map((row) => ({ label: row._id, count: row.count })), subscriptionState: subscriptionState.map((row) => ({ label: row._id, count: row.count })) } };
}

export interface AnalyticsDependencies { getDatabase?: () => Db; authenticate?: RequestHandler; authorizeBuyer?: RequestHandler; authorizeSeller?: RequestHandler; authorizeAdmin?: RequestHandler; now?: () => Date }
export function createAnalyticsRouter(dependencies: AnalyticsDependencies = {}): Router {
  const router = Router();
  const db = dependencies.getDatabase ?? getDatabase;
  const authenticate = dependencies.authenticate ?? verifyToken();
  const handlers = [
    ['/buyer', dependencies.authorizeBuyer ?? verifyBuyerOnly, (database: Db, id: ObjectId, query: RangeQuery, now: Date) => getBuyerAnalytics(database, id, query, now)],
    ['/seller', dependencies.authorizeSeller ?? verifySeller, (database: Db, id: ObjectId, query: RangeQuery, now: Date) => getSellerAnalytics(database, id, query, now)],
    ['/admin', dependencies.authorizeAdmin ?? verifyAdmin, (database: Db, _id: ObjectId, query: RangeQuery, now: Date) => getAdminAnalytics(database, query, now)],
  ] as const;
  for (const [path, authorize, fetch] of handlers) {
  router.get(path, authenticate, authorize, validateRequest({ query: analyticsRangeSchema }), async (req, res, next) => {
      try {
        const id = req.principal?.userId;
        if (id === undefined || !ObjectId.isValid(id)) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.');
        const result = await fetch(db(), new ObjectId(id), validated<RangeQuery>(req, 'query'), (dependencies.now ?? (() => new Date()))());
        setNoStore(res);
        res.status(200).json({ data: result });
      } catch (error) { next(error); }
    });
  }
  return router;
}
