import { normalizePickerImageAsset } from './imageNormalization';
import type { PhotoGeneration } from './pendingImagePickerRecovery';

type PhotoPreparationNotice = {
  kind: 'error' | 'offline' | 'permission-denied';
  title: string;
  description: string;
  actionLabel?: string;
  actionAccessibilityHint?: string;
  onAction?: () => void;
};

export type PhotoPreparationOutcome = 'selected' | 'stale' | 'failed';
export type PhotoPreparationErrorPolicy = 'allowlisted' | 'generic';

const ALLOWLISTED_PREPARATION_ERRORS = new Set([
  'This photo is too large to process. Choose a smaller image.',
]);

export type PhotoPreparationOptions = {
  photoGeneration: PhotoGeneration;
  setPreparing: (preparing: boolean) => void;
  readDimensions: (uri: string) => Promise<{ width: number; height: number }>;
  fallbackDimensionSpace?: 'encoded' | 'visual';
  onBegin: () => void;
  setNotice: (notice: PhotoPreparationNotice | null) => void;
  setSelectedPhoto: (image: string) => void;
};

/**
 * The single Home preparation path for camera, gallery and recovered Android
 * picker assets. Generation checks prevent late normalization from replacing
 * a newer photo or undoing a user reset.
 */
export function createPhotoPreparation({
  photoGeneration,
  setPreparing,
  readDimensions,
  fallbackDimensionSpace = 'encoded',
  onBegin,
  setNotice,
  setSelectedPhoto,
}: PhotoPreparationOptions) {
  async function prepareAndSelectPhoto(
    uri: string,
    width: number,
    height: number,
    orientation: unknown,
    failureDescription: string,
    errorPolicy: PhotoPreparationErrorPolicy = 'allowlisted',
  ): Promise<PhotoPreparationOutcome> {
    const generation = ++photoGeneration.current;
    setPreparing(true);
    // Invalidate a pending redesign before dimension lookup or normalization can await.
    onBegin();

    try {
      const normalized = await normalizePickerImageAsset(
        uri,
        width,
        height,
        orientation,
        () => readDimensions(uri),
        fallbackDimensionSpace,
      );
      if (generation !== photoGeneration.current) return 'stale';
      setSelectedPhoto(normalized.dataUrl);
      return 'selected';
    } catch (error) {
      if (generation !== photoGeneration.current) return 'stale';
      // Recovered-image failures are reported by the recovery coordinator,
      // which always uses generic restore copy. Ordinary picks retain only
      // explicitly allowlisted, actionable application errors.
      if (errorPolicy === 'allowlisted') {
        const actionableMessage = error instanceof Error && ALLOWLISTED_PREPARATION_ERRORS.has(error.message)
          ? error.message
          : failureDescription;
        setNotice({
          kind: 'error',
          title: 'Photo unavailable',
          description: actionableMessage,
        });
      }
      return 'failed';
    } finally {
      if (generation === photoGeneration.current) setPreparing(false);
    }
  }

  return prepareAndSelectPhoto;
}
