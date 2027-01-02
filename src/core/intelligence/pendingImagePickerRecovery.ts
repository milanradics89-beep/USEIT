import type {
  ImagePickerAsset,
  ImagePickerErrorResult,
  ImagePickerResult,
} from 'expo-image-picker';

export type PendingImagePickerResult = ImagePickerErrorResult | ImagePickerResult | null;
export type PendingImagePickerRecoveryOutcome =
  | 'unsupported'
  | 'no-result'
  | 'cancelled'
  | 'stale'
  | 'restored'
  | 'error';

export function createPendingImagePickerResultReader(
  read: () => Promise<PendingImagePickerResult>,
): () => Promise<PendingImagePickerResult> {
  let pendingRead: Promise<PendingImagePickerResult> | null = null;
  return () => {
    pendingRead ??= read();
    return pendingRead;
  };
}

export function classifyPendingImagePickerResult(
  result: PendingImagePickerResult,
):
  | { kind: 'none' }
  | { kind: 'cancelled' }
  | { kind: 'error' }
  | { kind: 'asset'; asset: ImagePickerAsset } {
  if (result === null) return { kind: 'none' };
  if ('code' in result) return { kind: 'error' };
  if (result.canceled) return { kind: 'cancelled' };

  const asset = result.assets?.[0];
  if (!asset || (asset.type != null && asset.type !== 'image')) {
    return { kind: 'error' };
  }
  return { kind: 'asset', asset };
}

async function restorePendingImagePickerAsset(options: {
  asset: ImagePickerAsset;
  onAsset: (asset: ImagePickerAsset) => Promise<void | 'selected' | 'stale' | 'failed'>;
  onError: () => void;
  isCurrent: () => boolean;
}): Promise<PendingImagePickerRecoveryOutcome> {
  try {
    const preparation = await options.onAsset(options.asset);
    if (!options.isCurrent() || preparation === 'stale') return 'stale';
    if (preparation === 'failed') {
      options.onError();
      return 'error';
    }
    return 'restored';
  } catch {
    if (!options.isCurrent()) return 'stale';
    options.onError();
    return 'error';
  }
}

export async function recoverPendingImagePickerResult(options: {
  platform: string;
  readPendingResult: () => Promise<PendingImagePickerResult>;
  onAsset: (asset: ImagePickerAsset) => Promise<void | 'selected' | 'stale' | 'failed'>;
  onError: () => void;
  isCurrent?: () => boolean;
}): Promise<PendingImagePickerRecoveryOutcome> {
  if (options.platform !== 'android') return 'unsupported';
  const isCurrent = options.isCurrent ?? (() => true);
  if (!isCurrent()) return 'stale';

  let pending: PendingImagePickerResult;
  try {
    pending = await options.readPendingResult();
  } catch {
    if (!isCurrent()) return 'stale';
    options.onError();
    return 'error';
  }

  // Android may return the picker result after the user has cancelled or
  // replaced the photo request. Never dispatch a late asset or stale error.
  if (!isCurrent()) return 'stale';

  const classified = classifyPendingImagePickerResult(pending);
  if (classified.kind === 'none') return 'no-result';
  if (classified.kind === 'cancelled') return 'cancelled';
  if (classified.kind === 'error') {
    options.onError();
    return 'error';
  }

  return restorePendingImagePickerAsset({
    asset: classified.asset,
    onAsset: options.onAsset,
    onError: options.onError,
    isCurrent,
  });
}


export type PhotoGeneration = { current: number };

export function shouldStartPendingImagePickerRecovery(platform: string): boolean {
  return platform === 'android';
}

export type HomePendingImagePickerRecoveryTask = {
  completion: Promise<PendingImagePickerRecoveryOutcome>;
  dispose: () => void;
};

/**
 * Owns the Android native-read phase separately from image preparation.
 * The Home gate stays closed while the native read is pending, then switches
 * to the normal preparation state before normalization can await.
 */
export function startHomePendingImagePickerRecovery(options: {
  platform: string;
  photoGeneration: PhotoGeneration;
  readPendingResult: () => Promise<PendingImagePickerResult>;
  prepareImage: (asset: ImagePickerAsset) => Promise<void | 'selected' | 'stale' | 'failed'>;
  onError: () => void;
  onRecoveryState: (recovering: boolean) => void;
}): HomePendingImagePickerRecoveryTask {
  if (!shouldStartPendingImagePickerRecovery(options.platform)) {
    return { completion: Promise.resolve('unsupported'), dispose: () => undefined };
  }

  const generation = ++options.photoGeneration.current;
  let preparationGeneration: number | null = null;
  let active = true;
  const isCurrent = () => active && (
    generation === options.photoGeneration.current ||
    preparationGeneration === options.photoGeneration.current
  );
  options.onRecoveryState(true);

  const completion = recoverPendingImagePickerResult({
    platform: options.platform,
    readPendingResult: options.readPendingResult,
    isCurrent,
    onAsset: async (asset) => {
      if (!isCurrent()) return 'stale';
      options.onRecoveryState(false);
      // prepareImage claims the photo generation synchronously before its
      // first await. Transfer recovery ownership to that preparation lease.
      const preparation = options.prepareImage(asset);
      preparationGeneration = options.photoGeneration.current;
      return preparation;
    },
    onError: () => {
      if (!isCurrent()) return;
      options.onError();
    },
  }).finally(() => {
    if (active) options.onRecoveryState(false);
  });

  return {
    completion,
    dispose: () => { active = false; },
  };
}
