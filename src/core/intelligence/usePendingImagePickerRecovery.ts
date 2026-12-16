import { useEffect, useRef } from 'react';
import { Platform } from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import type { ImagePickerAsset } from 'expo-image-picker';
import {
  createPendingImagePickerResultReader,
  recoverPendingImagePickerResult,
} from './pendingImagePickerRecovery';

type PhotoGeneration = { current: number };

type RecoveryOptions = {
  photoGeneration: PhotoGeneration;
  prepareImage: (asset: ImagePickerAsset) => Promise<void>;
  onError: () => void;
  onRecoveryState: (recovering: boolean) => void;
};

function usePendingImagePickerRecovery(options: RecoveryOptions): void {
  const optionsRef = useRef(options);
  optionsRef.current = options;

  const readerRef = useRef<(() => ReturnType<typeof ImagePicker.getPendingResultAsync>) | null>(null);
  if (readerRef.current === null) {
    // Retain one native result read across React Strict Mode effect replays.
    readerRef.current = createPendingImagePickerResultReader(
      () => ImagePicker.getPendingResultAsync()
    );
  }

  useEffect(() => {
    if (Platform.OS !== 'android') return;

    const generation = ++optionsRef.current.photoGeneration.current;
    let active = true;
    optionsRef.current.onRecoveryState(true);
    void recoverPendingImagePickerResult({
      platform: Platform.OS,
      readPendingResult: readerRef.current!,
      isCurrent: () => active && generation === optionsRef.current.photoGeneration.current,
      onAsset: async (asset) => {
        const current = optionsRef.current;
        if (generation !== current.photoGeneration.current) return;
        // The native pending-result read is complete. prepareImage synchronously
        // marks photo preparation before its first await, so the UI stays blocked.
        current.onRecoveryState(false);
        await current.prepareImage(asset);
      },
      onError: () => {
        const current = optionsRef.current;
        if (generation !== current.photoGeneration.current) return;
        current.onError();
      },
    }).finally(() => {
      if (active) optionsRef.current.onRecoveryState(false);
    });
    return () => { active = false; };
  }, []);
}

type PrepareAndSelectPhoto = (
  uri: string,
  width: number,
  height: number,
  orientation: unknown,
  failureDescription: string,
) => Promise<void>;

type RecoveryNoticeSetter = (notice: {
  kind: 'error';
  title: string;
  description: string;
}) => void;

/**
 * Connect Android's recovered native picker asset to the same normalization
 * path used by ordinary camera/gallery selections.
 */
export function useHomePendingImagePickerRecovery(
  photoGeneration: PhotoGeneration,
  prepareAndSelectPhoto: PrepareAndSelectPhoto,
  onRecoveryState: (recovering: boolean) => void,
  setNotice: RecoveryNoticeSetter,
): void {
  usePendingImagePickerRecovery({
    photoGeneration,
    prepareImage: (asset) => prepareAndSelectPhoto(
      asset.uri,
      asset.width,
      asset.height,
      asset.exif?.Orientation,
      'USEIT could not restore the photo selected before Android restarted the activity. Please choose it again.',
    ),
    onRecoveryState,
    onError: () => setNotice({
      kind: 'error',
      title: 'Photo could not be restored',
      description: 'Android closed USEIT while the photo picker was open. Please choose the photo again.',
    }),
  });
}
