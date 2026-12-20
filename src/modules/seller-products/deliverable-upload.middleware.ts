import multer, { MulterError } from 'multer';
import type { RequestHandler } from 'express';
import { env } from '../../config/env.js';
import { AppError } from '../../shared/errors.js';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: env.uploadMaxBytes,
    files: 1,
    fields: 0,
    parts: 1,
  },
});

export function mapDeliverableUploadError(error: unknown): unknown {
  if (!(error instanceof MulterError)) return error;
  if (error.code === 'LIMIT_FILE_SIZE') {
    return new AppError(400, 'FILE_TOO_LARGE', 'The file exceeds the upload limit.');
  }
  return new AppError(
    400,
    'VALIDATION_ERROR',
    'Upload exactly one file using the file field and no additional fields.',
  );
}

export const receiveDeliverableFile: RequestHandler = (req, res, next) => {
  upload.single('file')(req, res, (error: unknown) => {
    next(error === undefined ? undefined : mapDeliverableUploadError(error));
  });
};
