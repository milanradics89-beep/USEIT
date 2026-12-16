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

export async function recoverPendingImagePickerResult(options: {
  platform: string;
  readPendingResult: () => Promise<PendingImagePickerResult>;
  onAsset: (asset: ImagePickerAsset) => Promise<void>;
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

  try {
    await options.onAsset(classified.asset);
    return 'restored';
  } catch {
    options.onError();
    return 'error';
  }
}
