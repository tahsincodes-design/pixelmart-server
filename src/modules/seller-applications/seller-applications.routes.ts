import { ObjectId, type Db, type Document } from 'mongodb';
import { Router, type RequestHandler } from 'express';
import { z } from 'zod';
import { validateRequest, validated } from '../../middleware/validate.js';
import { verifyAdmin, verifyBuyer, verifyBuyerOnly, verifyToken } from '../auth/middleware.js';
import { AppError } from '../../shared/errors.js';
import { setNoStore } from '../../shared/http.js';

const applicationBody = z.strictObject({ businessName: z.string().trim().min(2).max(100), experience: z.string().trim().min(20).max(2000), productTypes: z.array(z.string().trim().min(2).max(40)).min(1).max(8) });
const decisionBody = z.strictObject({ decision: z.enum(['approved', 'rejected']), reason: z.string().trim().max(500).optional() });
type User = Document & { _id: ObjectId; role: string; name?: string; email?: string; image?: string; sellerApplication?: Document };

export function createSellerApplicationsRouter(getDb: () => Db, auth: { authenticate?: RequestHandler; authorizeApplicant?: RequestHandler; authorizeAdmin?: RequestHandler } = {}): Router {
  const router = Router();
  const authenticate = auth.authenticate ?? verifyToken();
  const authorizeApplicant = auth.authorizeApplicant ?? verifyBuyer;
  router.get('/me', authenticate, authorizeApplicant, async (req, res, next) => {
    try { setNoStore(res); const user = await getDb().collection<User>('users').findOne({ _id: new ObjectId(req.principal!.userId) }); res.json({ data: { status: user?.sellerApplication?.status ?? 'NOT_APPLIED', application: user?.sellerApplication ?? null } }); }
    catch (error) { next(error); }
  });
  router.post('/me', authenticate, auth.authorizeApplicant ?? verifyBuyerOnly, validateRequest({ body: applicationBody }), async (req, res, next) => {
    try {
      setNoStore(res); const userId = new ObjectId(req.principal!.userId); const now = new Date(); const input = validated<z.infer<typeof applicationBody>>(req, 'body');
      const result = await getDb().collection<User>('users').updateOne(
        { _id: userId, role: 'buyer', 'sellerApplication.status': { $ne: 'PENDING' } },
        { $set: { sellerApplication: { ...input, status: 'PENDING', submittedAt: now, decidedAt: null, decidedBy: null, decisionReason: null } } },
      );
      if (result.modifiedCount !== 1) throw new AppError(409, 'APPLICATION_PENDING', 'A pending application already exists, or this account is no longer a buyer.');
      res.status(201).json({ data: { status: 'PENDING', submittedAt: now.toISOString() } });
    } catch (error) { next(error); }
  });
  const admin = Router(); admin.use(auth.authenticate ?? verifyToken(), auth.authorizeAdmin ?? verifyAdmin);
  admin.get('/applications', async (_req, res, next) => { try { setNoStore(res); const users = await getDb().collection<User>('users').find({ 'sellerApplication.status': 'PENDING' }, { projection: { name: 1, email: 1, image: 1, sellerApplication: 1 } }).sort({ 'sellerApplication.submittedAt': 1 }).toArray(); res.json({ data: users.map((u) => ({ userId: u._id.toHexString(), name: u.name, email: u.email, image: u.image, application: u.sellerApplication })) }); } catch (error) { next(error); } });
  admin.post('/applications/:userId/decision', validateRequest({ body: decisionBody }), async (req, res, next) => {
    try {
      setNoStore(res); const rawUserId = req.params.userId; if (typeof rawUserId !== 'string' || !ObjectId.isValid(rawUserId)) throw new AppError(400, 'INVALID_INPUT', 'Invalid applicant id.');
      const input = validated<z.infer<typeof decisionBody>>(req, 'body'); const userId = new ObjectId(rawUserId); const now = new Date();
      const update: Document = { 'sellerApplication.status': input.decision.toUpperCase(), 'sellerApplication.decidedAt': now, 'sellerApplication.decidedBy': new ObjectId(req.principal!.userId), 'sellerApplication.decisionReason': input.decision === 'rejected' ? input.reason ?? null : null, updatedAt: now };
      if (input.decision === 'approved') update.role = 'seller';
      const result = await getDb().collection<User>('users').updateOne({ _id: userId, role: 'buyer', 'sellerApplication.status': 'PENDING' }, { $set: update });
      if (result.modifiedCount !== 1) throw new AppError(409, 'APPLICATION_STATE_CHANGED', 'This application is no longer pending.');
      res.json({ data: { userId: userId.toHexString(), status: input.decision.toUpperCase(), decidedAt: now.toISOString() } });
    } catch (error) { next(error); }
  });
  router.use('/admin', admin); return router;
}
