import { IMAGE_NORMALIZATION_MAX_DIMENSION } from './imageLimits';
import type { NormalizedImage } from './imageNormalization';
import { validateImageUri } from './imageInput';

export type PreparedPhoto = Readonly<{
  dataUrl: string;
  width: number;
  height: number;
}>;

export function createPreparedPhoto(normalized: NormalizedImage): PreparedPhoto {
  const mimeType = validateImageUri(normalized.dataUrl);
  if (mimeType !== 'image/jpeg') {
    throw new Error('Prepared photo must be a normalized JPEG data URL.');
  }

  const { width, height } = normalized;
  if (
    !Number.isFinite(width)
    || !Number.isFinite(height)
    || width <= 0
    || height <= 0
    || Math.max(width, height) > IMAGE_NORMALIZATION_MAX_DIMENSION
  ) {
    throw new Error('Prepared photo dimensions are invalid.');
  }

  // Keep the exact same base64 data URL for preview and every backend operation.
  // Never regenerate, re-encode, or resize the preview independently.
  return Object.freeze({
    dataUrl: normalized.dataUrl,
    width,
    height,
  });
}

export function photoPreviewSource(photo: PreparedPhoto): { readonly uri: string } {
  return Object.freeze({ uri: photo.dataUrl });
}

export function photoAnalysisDataUrl(photo: PreparedPhoto): string {
  return photo.dataUrl;
}
