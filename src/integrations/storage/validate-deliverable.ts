import { fileTypeFromBuffer } from 'file-type';
import { AppError } from '../../shared/errors.js';
import {
  SUPPORTED_DELIVERABLE_TYPES,
  type DeliverableMimeType,
} from './upload-types.js';

export interface DeliverableFileInput {
  buffer: Buffer;
  originalname: string;
  mimetype: string;
  size: number;
}

export interface ValidatedDeliverable {
  originalFilename: string;
  mimeType: DeliverableMimeType;
  extension: string;
  sizeBytes: number;
}

function invalidFile(): AppError {
  return new AppError(
    400,
    'INVALID_FILE_TYPE',
    'Choose a supported file whose contents match its filename.',
  );
}

export async function validateDeliverable(
  file: DeliverableFileInput,
  maxBytes: number,
  allowedMimeTypes: readonly string[],
): Promise<ValidatedDeliverable> {
  if (!Number.isSafeInteger(file.size) || file.size < 1 || file.size > maxBytes) {
    throw new AppError(400, 'FILE_TOO_LARGE', 'The file is empty or exceeds the upload limit.');
  }
  if (file.buffer.byteLength !== file.size) throw invalidFile();

  const detected = await fileTypeFromBuffer(file.buffer);
  if (
    detected === undefined ||
    detected.mime !== file.mimetype ||
    !Object.prototype.hasOwnProperty.call(SUPPORTED_DELIVERABLE_TYPES, detected.mime) ||
    !allowedMimeTypes.includes(detected.mime)
  ) {
    throw invalidFile();
  }

  const allowedExtensions =
    SUPPORTED_DELIVERABLE_TYPES[detected.mime as DeliverableMimeType];
  const sanitizedFilename = file.originalname
    .replace(/[\\/]+/g, '/')
    .split('/')
    .pop()
    ?.replace(/[\u0000-\u001f\u007f]/g, '')
    .trim();

  if (
    sanitizedFilename === undefined ||
    sanitizedFilename.length < 1 ||
    sanitizedFilename.length > 255
  ) {
    throw invalidFile();
  }

  const extension = sanitizedFilename.slice(sanitizedFilename.lastIndexOf('.')).toLowerCase();
  if (!allowedExtensions.includes(extension as never)) throw invalidFile();

  return {
    originalFilename: sanitizedFilename,
    mimeType: detected.mime as DeliverableMimeType,
    extension,
    sizeBytes: file.size,
  };
}
