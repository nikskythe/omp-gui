import type { ImageAttachment } from '../../server/types';

const MAX_EDGE = 1600;
const MAX_BYTES = 700 * 1024;

/** Downscale large images before encoding. The caller checks the full request size. */
export async function toAttachment(file: File): Promise<ImageAttachment | undefined> {
  if (!file.type.startsWith('image/')) return undefined;
  let blob: Blob = file;
  if (file.type !== 'image/gif' && file.size > 256 * 1024) {
    try {
      const bitmap = await createImageBitmap(file);
      try {
        const scale = Math.min(1, MAX_EDGE / Math.max(bitmap.width, bitmap.height));
        const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)), Math.max(1, Math.round(bitmap.height * scale)));
        const context = canvas.getContext('2d');
        if (context) {
          context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
          for (const quality of [0.85, 0.6]) {
            blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
            if (blob.size <= MAX_BYTES) break;
          }
        }
      } finally { bitmap.close(); }
    } catch { /* keep the original file */ }
  }
  if (!blob.size || blob.size > MAX_BYTES) return undefined;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return { type: 'image', data: btoa(binary), mimeType: blob.type || 'image/png' };
}