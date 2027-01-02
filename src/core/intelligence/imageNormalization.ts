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
 * Resolve source dimensions into the visual coordinate space used by resizing.
 * ImagePicker dimensions are already visual. React Native 0.86's Image.getSize
 * fallback dimensions are also visual after native EXIF axis handling.
 */
export function resolveVisualDimensions(
  width: number,
  height: number,
  orientation?: unknown,
  dimensionSpace: 'encoded' | 'visual' = 'encoded',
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

  return swapsAxes && dimensionSpace === 'encoded'
    ? { width: height, height: width }
    : { width, height };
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
 * Normalizes an Expo ImagePicker asset using visual (EXIF-aware) dimensions.
 * Picker dimensions and React Native 0.86 Image.getSize fallback dimensions
 * are visual. The optional fallbackDimensionSpace override supports alternate
 * adapters that expose encoded pixel-buffer dimensions.
 */
export async function normalizePickerImageAsset(
  uri: string,
  width: number,
  height: number,
  orientation: unknown,
  readDimensions: () => Promise<{ width: number; height: number }>,
  fallbackDimensionSpace: 'encoded' | 'visual' = 'visual',
): Promise<NormalizedImage> {
  const hasDimensions = [width, height].every(
    (value) => Number.isFinite(value) && value > 0,
  );
  // expo-image-picker already reports visual dimensions for valid assets,
  // including the axis swap for EXIF orientations 5–8. Reapplying the EXIF
  // correction here would undo that normalization and can exceed the resize cap.
  // React Native 0.86 Image.getSize returns visual dimensions after EXIF axis
  // handling. Callers only opt into 'encoded' for an adapter that returns raw
  // pixel-buffer dimensions.
  let sourceDimensions: { width: number; height: number };
  if (hasDimensions) {
    sourceDimensions = resolveVisualDimensions(width, height, orientation, 'visual');
  } else {
    const decodedDimensions = await readDimensions();
    sourceDimensions = resolveVisualDimensions(
      decodedDimensions.width,
      decodedDimensions.height,
      orientation,
      fallbackDimensionSpace,
    );
  }

  return normalizeImageAsset(uri, sourceDimensions.width, sourceDimensions.height);
}
