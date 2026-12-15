import type { ImagePickerAsset } from 'expo-image-picker';
import { usePendingImagePickerRecovery } from '../core/intelligence/usePendingImagePickerRecovery';

type PhotoGeneration = { current: number };
type RecoveryNotice = { kind: 'error'; title: string; description: string };
type PrepareAndSelectPhoto = (
  uri: string,
  width: number,
  height: number,
  orientation: unknown,
  failureDescription: string,
) => Promise<void>;

export function useHomePhotoPickerRecovery(
  photoGeneration: PhotoGeneration,
  prepareAndSelectPhoto: PrepareAndSelectPhoto,
  setNotice: (notice: RecoveryNotice) => void,
): void {
  usePendingImagePickerRecovery({
    photoGeneration,
    prepareImage: (asset: ImagePickerAsset) => prepareAndSelectPhoto(
      asset.uri,
      asset.width,
      asset.height,
      asset.exif?.Orientation,
      'USEIT could not restore the photo selected before Android restarted the activity. Please choose it again.',
    ),
    onError: () => setNotice({
      kind: 'error',
      title: 'Photo could not be restored',
      description: 'Android closed USEIT while the photo picker was open. Please choose the photo again.',
    }),
  });
}
