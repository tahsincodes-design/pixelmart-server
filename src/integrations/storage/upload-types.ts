export const SUPPORTED_DELIVERABLE_TYPES = {
  'application/pdf': ['.pdf'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/webp': ['.webp'],
  'audio/mpeg': ['.mp3'],
  'video/mp4': ['.mp4'],
  'video/webm': ['.webm'],
} as const;

export type DeliverableMimeType = keyof typeof SUPPORTED_DELIVERABLE_TYPES;

export const DEFAULT_DELIVERABLE_MIME_TYPES = Object.keys(
  SUPPORTED_DELIVERABLE_TYPES,
) as DeliverableMimeType[];
