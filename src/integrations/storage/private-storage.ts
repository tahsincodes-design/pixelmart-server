import { randomUUID } from 'node:crypto';
import { mkdir, open, realpath, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DeleteObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { env } from '../../config/env.js';

export interface PrivateStorage {
  put(
    key: string,
    body: Buffer,
    contentType: string,
    checksumSha256: string,
  ): Promise<void>;
  delete(key: string): Promise<void>;
}

const serverRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '../../../',
);
const forbiddenLocalRoots = [
  serverRoot,
  path.resolve(serverRoot, '..', 'pixelmart-client'),
  path.resolve(serverRoot, '..', 'public'),
];

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === '' ||
    (relative !== '..' &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

function assertPrivateLocalRoot(root: string): void {
  if (
    forbiddenLocalRoots.some(
      (forbidden) => isWithin(forbidden, root) || isWithin(root, forbidden),
    )
  ) {
    throw new Error('Local private storage must stay outside the application web roots.');
  }
}

function assertSafeKey(key: string): string[] {
  const parts = key.split('/');
  if (
    parts.length < 4 ||
    parts.some((part) => part === '' || part === '.' || part === '..' || part.includes('\\'))
  ) {
    throw new Error('Invalid private storage key.');
  }
  return parts;
}

function createS3Storage(): PrivateStorage {
  const client = new S3Client({
    region: env.s3Region,
    ...(env.s3Endpoint !== undefined
      ? { endpoint: env.s3Endpoint, forcePathStyle: true }
      : {}),
    ...(env.s3AccessKeyId !== undefined && env.s3SecretAccessKey !== undefined
      ? {
          credentials: {
            accessKeyId: env.s3AccessKeyId,
            secretAccessKey: env.s3SecretAccessKey,
          },
        }
      : {}),
  });
  const bucket = env.s3BucketPrivate;
  if (bucket === undefined) throw new Error('Private S3 bucket configuration is missing.');

  return {
    async put(key, body, contentType, checksumSha256) {
      assertSafeKey(key);
      await client.send(
        new PutObjectCommand({
          Bucket: bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          ChecksumSHA256: checksumSha256,
        }),
      );
    },
    async delete(key) {
      assertSafeKey(key);
      await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    },
  };
}

export function createLocalPrivateStorage(rootDirectory: string): PrivateStorage {
  const configuredRoot = path.resolve(rootDirectory);

  async function getPrivatePath(key: string, createParent: boolean): Promise<string> {
    const parts = assertSafeKey(key);
    assertPrivateLocalRoot(configuredRoot);
    await mkdir(configuredRoot, { recursive: true, mode: 0o700 });
    const root = await realpath(configuredRoot);
    assertPrivateLocalRoot(root);
    const target = path.resolve(root, ...parts);
    if (!target.startsWith(`${root}${path.sep}`)) {
      throw new Error('Private storage path escaped its root.');
    }
    const parent = path.dirname(target);
    if (createParent) await mkdir(parent, { recursive: true, mode: 0o700 });
    const resolvedParent = await realpath(parent);
    if (!resolvedParent.startsWith(`${root}${path.sep}`)) {
      throw new Error('Private storage path escaped its root.');
    }
    return target;
  }

  return {
    async put(key, body) {
      const target = await getPrivatePath(key, true);
      const temporaryPath = `${target}.${randomUUID()}.tmp`;
      try {
        const handle = await open(temporaryPath, 'wx', 0o600);
        try {
          await handle.writeFile(body);
        } finally {
          await handle.close();
        }
        await rename(temporaryPath, target);
      } catch (error) {
        await rm(temporaryPath, { force: true });
        throw error;
      }
    },
    async delete(key) {
      const target = await getPrivatePath(key, false);
      await rm(target, { force: true });
    },
  };
}

let privateStorage: PrivateStorage | null = null;

export function getPrivateStorage(): PrivateStorage {
  if (privateStorage === null) {
    privateStorage =
      env.storageDriver === 's3'
        ? createS3Storage()
        : createLocalPrivateStorage(
            env.storageLocalRoot ??
              path.resolve(process.cwd(), '..', 'pixelmart-private-storage'),
          );
  }
  return privateStorage;
}
