import * as FileSystem from 'expo-file-system/legacy';
import { ImageManipulator, SaveFormat } from 'expo-image-manipulator';
import { validateImageUri } from './imageInput';

export const IMAGE_NORMALIZATION_MAX_DIMENSION = 2048;
const MAX_DATA_URL_ATTEMPTS = [IMAGE_NORMALIZATION_MAX_DIMENSION, 1600, 1280, 960, 720] as const;
const JPEG_QUALITY = 0.82;

export type NormalizedImage = {
  dataUrl: string;
  width: number;
  height: number;
};

/**
 * Image.getSize can return encoded dimensions for EXIF-rotated assets.
 * Orientations 5-8 rotate the visual axes; correct them before choosing
 * the resize direction. Only the orientation scalar is consumed.
 */
export function resolveVisualDimensions(
  width: number,
  height: number,
  orientation?: unknown
): { width: number; height: number } {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('Image dimensions are unavailable.');
  }

  const parsedOrientation = typeof orientation === 'number'
    ? orientation
    : typeof orientation === 'string' && orientation.trim() !== ''
      ? Number(orientation)
      : Number.NaN;
  const swapsAxes = [5, 6, 7, 8].includes(parsedOrientation);

  return swapsAxes ? { width: height, height: width } : { width, height };
}

export function getResizeAction(
  width: number,
  height: number,
  maxDimension: number
): { width: number } | { height: number } | undefined {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
    throw new Error('Image dimensions are unavailable.');
  }
  if (!Number.isFinite(maxDimension) || maxDimension <= 0) {
    throw new Error('Image resize limit is invalid.');
  }
  if (Math.max(width, height) <= maxDimension) return undefined;
  return width >= height ? { width: maxDimension } : { height: maxDimension };
}

export async function normalizeImageAsset(
  uri: string,
  sourceWidth: number,
  sourceHeight: number
): Promise<NormalizedImage> {
  if (typeof uri !== 'string' || uri.trim().length === 0) {
    throw new Error('Image file is unavailable.');
  }

  for (const maxDimension of MAX_DATA_URL_ATTEMPTS) {
    const context = ImageManipulator.manipulate(uri);
    let rendered: Awaited<ReturnType<typeof context.renderAsync>> | undefined;
    let outputUri: string | undefined;

    try {
      const resize = getResizeAction(sourceWidth, sourceHeight, maxDimension);
      if (resize) context.resize(resize);

      rendered = await context.renderAsync();
      const saved = await rendered.saveAsync({
        format: SaveFormat.JPEG,
        compress: JPEG_QUALITY,
        base64: true,
      });
      outputUri = saved.uri;

      if (!saved.base64) throw new Error('The image could not be encoded.');
      const dataUrl = `data:image/jpeg;base64,${saved.base64}`;
      try {
        validateImageUri(dataUrl);
        return { dataUrl, width: saved.width, height: saved.height };
      } catch (error) {
        if (!(error instanceof Error) || error.message !== 'Image is too large. Please choose a smaller photo.') {
          throw error;
        }
      }
    } finally {
      if (outputUri) {
        await FileSystem.deleteAsync(outputUri, { idempotent: true }).catch(() => undefined);
      }
      rendered?.release();
      context.release();
    }
  }

  throw new Error('This photo is too large to process. Choose a smaller image.');
}


/**
 * Normalizes an Expo ImagePicker asset using its visual (EXIF-aware) dimensions.
 * Picker dimensions are used when available; Image.getSize is only a fallback.
 * The manipulator remains responsible for applying the encoded image orientation.
 */
export async function normalizePickerImageAsset(
  uri: string,
  width: number,
  height: number,
  orientation: unknown,
  readDimensions: () => Promise<{ width: number; height: number }>,
): Promise<NormalizedImage> {
  const hasDimensions = [width, height].every(
    (value) => Number.isFinite(value) && value > 0,
  );
  const sourceDimensions = hasDimensions
    ? { width, height }
    : await readDimensions();
  const visualDimensions = resolveVisualDimensions(
    sourceDimensions.width,
    sourceDimensions.height,
    orientation,
  );

  return normalizeImageAsset(
    uri,
    visualDimensions.width,
    visualDimensions.height,
  );
}
