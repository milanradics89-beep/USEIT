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

export type PhotoPreparationOptions = {
  photoGeneration: PhotoGeneration;
  setPreparing: (preparing: boolean) => void;
  readDimensions: (uri: string) => Promise<{ width: number; height: number }>;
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
  ): Promise<void> {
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
      );
      if (generation !== photoGeneration.current) return;
      setSelectedPhoto(normalized.dataUrl);
    } catch {
      if (generation !== photoGeneration.current) return;
      // Use context-specific copy instead of exposing native decoder or
      // filesystem details in the UI.
      setNotice({
        kind: 'error',
        title: 'Photo unavailable',
        description: failureDescription,
      });
    } finally {
      if (generation === photoGeneration.current) setPreparing(false);
    }
  }

  return prepareAndSelectPhoto;
}
