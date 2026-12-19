import { z } from 'zod';
import { ObjectId, type Db, type Document } from 'mongodb';
import { connectDatabase, disconnectDatabase } from '../src/db/mongo.js';
import { getAuth } from '../src/modules/auth/auth.js';

interface UserDocument extends Document {
  email?: unknown;
  role?: unknown;
  blocked?: unknown;
  deletedAt?: unknown;
}

class BootstrapError extends Error {}

const credentialsSchema = z.object({
  email: z.string().trim().email().max(320),
  name: z.string().trim().min(1).max(100).optional(),
  password: z
    .string()
    .min(6)
    .max(128)
    .regex(/[a-z]/, 'must include a lowercase letter')
    .regex(/[A-Z]/, 'must include an uppercase letter')
    .optional(),
  reason: z.string().trim().min(1).max(500),
});

function requiredCredentials() {
  const parsed = credentialsSchema.safeParse({
    email: process.env.ADMIN_BOOTSTRAP_EMAIL,
    name: process.env.ADMIN_BOOTSTRAP_NAME || undefined,
    password: process.env.ADMIN_BOOTSTRAP_PASSWORD || undefined,
    reason: process.env.ADMIN_BOOTSTRAP_REASON,
  });
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((issue) => `${issue.path.join('.')}: ${issue.message}`)
      .join('; ');
    throw new BootstrapError(`Invalid bootstrap configuration: ${issues}`);
  }
  return parsed.data;
}

function isRole(value: unknown): value is 'buyer' | 'seller' | 'admin' {
  return value === 'buyer' || value === 'seller' || value === 'admin';
}

async function promoteToAdmin(
  database: Db,
  userId: ObjectId,
  reason: string,
): Promise<'promoted-existing' | 'already-admin'> {
  const users = database.collection<UserDocument>('users');
  const user = await users.findOne({ _id: userId });
  if (
    user === null ||
    !isRole(user.role) ||
    user.blocked === true ||
    user.deletedAt != null
  ) {
    throw new BootstrapError('The selected account is unavailable for Admin bootstrap.');
  }

  if (user.role === 'admin') return 'already-admin';

  const changedAt = new Date();
  const result = await users.updateOne(
    {
      _id: userId,
      role: user.role,
      blocked: false,
      deletedAt: null,
    },
    {
      $set: {
        role: 'admin',
        roleAudit: {
          actorId: null,
          from: user.role,
          to: 'admin',
          changedAt,
          reason,
        },
      },
      $inc: { governanceRevision: 1 },
    },
  );

  if (result.modifiedCount === 1) return 'promoted-existing';

  const latestUser = await users.findOne({ _id: userId });
  if (
    latestUser !== null &&
    latestUser.role === 'admin' &&
    latestUser.blocked !== true &&
    latestUser.deletedAt == null
  ) {
    return 'already-admin';
  }
  throw new BootstrapError('The selected account changed during Admin bootstrap; rerun after review.');
}

async function main(): Promise<void> {
  const credentials = requiredCredentials();
  const database = await connectDatabase();

  try {
    const users = database.collection<UserDocument>('users');
    let target = await users.findOne({ email: credentials.email.toLowerCase() });
    let outcome: 'promoted-existing' | 'already-admin';

    if (target === null) {
      if (credentials.name === undefined || credentials.password === undefined) {
        throw new BootstrapError('A new account requires ADMIN_BOOTSTRAP_NAME and ADMIN_BOOTSTRAP_PASSWORD.');
      }

      const created = await getAuth().api.signUpEmail({
        body: {
          email: credentials.email.toLowerCase(),
          name: credentials.name,
          password: credentials.password,
        },
      });
      if (!/^[0-9a-f]{24}$/i.test(created.user.id)) {
        throw new BootstrapError('Better Auth returned an invalid account identifier.');
      }
      target = await users.findOne({ _id: new ObjectId(created.user.id) });
      if (target === null) {
        throw new BootstrapError('The new account could not be loaded for Admin promotion.');
      }
    }

    if (!(target._id instanceof ObjectId)) {
      throw new BootstrapError('The selected account has an invalid database identifier.');
    }

    outcome = await promoteToAdmin(database, target._id, credentials.reason);
    console.log(JSON.stringify({
      level: 'info',
      component: 'create-admin',
      outcome,
      userId: target._id.toHexString(),
    }));
  } finally {
    await disconnectDatabase();
  }
}

main().catch((error: unknown) => {
  console.error(JSON.stringify({
    level: 'error',
    component: 'create-admin',
    message: error instanceof BootstrapError
      ? error.message
      : 'Admin bootstrap failed; unexpected error details are suppressed.',
    error: { name: error instanceof Error ? error.name : 'UnknownError' },
  }));
  process.exitCode = 1;
});
