import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import express, { type RequestHandler } from 'express';
import { ObjectId, type Db } from 'mongodb';
import test from 'node:test';
import { errorHandler } from '../../middleware/error-handler.js';
import { AppError } from '../../shared/errors.js';
import { createSellerApplicationsRouter } from './seller-applications.routes.js';

const buyerId = new ObjectId('67d000000000000000000001');
const secondBuyerId = new ObjectId('67d000000000000000000002');
const adminId = new ObjectId('67d000000000000000000003');

function fakeDb() {
  const docs = [
    { _id: buyerId, role: 'buyer', name: 'A Buyer', email: 'a@example.test' },
    { _id: secondBuyerId, role: 'buyer', name: 'B Buyer', email: 'b@example.test' },
  ] as Array<Record<string, unknown>>;
  const users = {
    findOne: async (filter: Record<string, unknown>) => docs.find((doc) => doc._id instanceof ObjectId && doc._id.equals(filter._id as ObjectId)) ?? null,
    find: () => ({ sort: () => ({ toArray: async () => docs.filter((doc) => (doc.sellerApplication as Record<string, unknown> | undefined)?.status === 'PENDING') }) }),
    updateOne: async (filter: Record<string, unknown>, update: { $set: Record<string, unknown> }) => {
      const doc = docs.find((candidate) => candidate._id instanceof ObjectId && candidate._id.equals(filter._id as ObjectId));
      if (!doc || (filter.role !== undefined && doc.role !== filter.role)) return { modifiedCount: 0 };
      const current = doc.sellerApplication as Record<string, unknown> | undefined;
      const appFilter = filter['sellerApplication.status'] as Record<string, unknown> | undefined;
      if (appFilter?.$ne !== undefined && current?.status === appFilter.$ne) return { modifiedCount: 0 };
      if (typeof filter['sellerApplication.status'] === 'string' && current?.status !== filter['sellerApplication.status']) return { modifiedCount: 0 };
      for (const [path, value] of Object.entries(update.$set)) {
        if (!path.startsWith('sellerApplication.')) doc[path] = value;
        else { doc.sellerApplication ??= {}; (doc.sellerApplication as Record<string, unknown>)[path.slice('sellerApplication.'.length)] = value; }
      }
      return { modifiedCount: 1 };
    },
  };
  return { db: { collection: () => users } as unknown as Db, docs };
}

test('seller applications prevent duplicates and guard admin decisions and role changes', async () => {
  const fake = fakeDb();
  const authenticate: RequestHandler = (req, _res, next) => {
    const role = req.get('x-test-role'); const userId = req.get('x-test-user') ?? buyerId.toHexString();
    if (role !== 'buyer' && role !== 'seller' && role !== 'admin') { next(new AppError(401, 'UNAUTHENTICATED', 'Authentication is required.')); return; }
    req.principal = { userId: role === 'admin' ? adminId.toHexString() : userId, role, sessionId: '67d000000000000000000004', blocked: false }; next();
  };
  const authorizeApplicant: RequestHandler = (req, _res, next) => req.principal?.role === 'buyer' || req.principal?.role === 'seller' ? next() : next(new AppError(403, 'FORBIDDEN', 'Buyer role required.'));
  const authorizeAdmin: RequestHandler = (req, _res, next) => req.principal?.role === 'admin' ? next() : next(new AppError(403, 'FORBIDDEN', 'Admin role required.'));
  const app = express(); app.use(express.json()); app.use(createSellerApplicationsRouter(() => fake.db, { authenticate, authorizeApplicant, authorizeAdmin })); app.use(errorHandler);
  const server = createServer(app); server.listen(0, '127.0.0.1'); await once(server, 'listening'); const address = server.address(); assert.ok(address && typeof address !== 'string'); const base = `http://127.0.0.1:${address.port}`;
  const headers = { 'content-type': 'application/json', 'x-test-role': 'buyer' };
  const body = JSON.stringify({ businessName: 'Studio North', experience: 'I have created digital illustration and design resources for several years.', productTypes: ['Illustrations', 'Templates'] });
  try {
    assert.equal((await fetch(`${base}/me`, { method: 'POST', headers, body })).status, 201);
    assert.equal((await fetch(`${base}/me`, { method: 'POST', headers, body })).status, 409);
    const pending = await fetch(`${base}/admin/applications`, { headers: { 'x-test-role': 'admin' } }); assert.equal(pending.status, 200); assert.equal((await pending.json() as { data: unknown[] }).data.length, 1);
    const decisionUrl = `${base}/admin/applications/${buyerId.toHexString()}/decision`;
    assert.equal((await fetch(decisionUrl, { method: 'POST', headers: { ...headers, 'x-test-role': 'admin' }, body: JSON.stringify({ decision: 'approved' }) })).status, 200);
    assert.equal(fake.docs[0]?.role, 'seller');
    assert.equal((await fetch(decisionUrl, { method: 'POST', headers: { ...headers, 'x-test-role': 'admin' }, body: JSON.stringify({ decision: 'approved' }) })).status, 409);
    assert.equal((await fetch(`${base}/me`, { method: 'POST', headers: { ...headers, 'x-test-user': secondBuyerId.toHexString() }, body })).status, 201);
    assert.equal((await fetch(`${base}/admin/applications/${secondBuyerId.toHexString()}/decision`, { method: 'POST', headers: { ...headers, 'x-test-role': 'admin' }, body: JSON.stringify({ decision: 'rejected', reason: 'Please include a more complete portfolio.' }) })).status, 200);
    assert.equal(fake.docs[1]?.role, 'buyer');
    assert.equal(((fake.docs[1]?.sellerApplication as Record<string, unknown>).status), 'REJECTED');
  } finally { server.close(); await once(server, 'close'); }
});
