import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const home = readFileSync(new URL('../../app/index.tsx', import.meta.url), 'utf8');
const photoPreparation = readFileSync(new URL('../core/intelligence/photoPreparation.ts', import.meta.url), 'utf8');

describe('USEIT Home recovery-state integration', () => {
  it('wires Home first-render recovery gating to the tested platform policy', () => {
    expect(home).toContain("import { shouldStartPendingImagePickerRecovery } from '../src/core/intelligence/pendingImagePickerRecovery';");
    expect(home).toContain('useState(shouldStartPendingImagePickerRecovery(Platform.OS))');
  });

  it('uses a single-flight abortable analysis request and ignores stale completions', () => {
    expect(home).toContain('useRef');
    expect(home).toContain('const analysisControllerRef = useRef<AbortController | null>(null);');
    expect(home).toContain('if (analysisControllerRef.current) return;');
    expect(home).toContain('analysisControllerRef.current?.abort();');
    expect(home).toContain('signal: controller.signal');
    expect(home).toContain('requestId !== analysisRequestIdRef.current');
  });

  it('validates camera and gallery data URLs through the same shared path', () => {
    expect(home).toContain("import { validateImageUri } from '../src/core/intelligence/imageInput';");
    expect(home).toContain('validateImageUri(imageUri);');
    expect(home).toContain("import { createPhotoPreparation } from '../src/core/intelligence/photoPreparation';");
    expect(home).toContain('const prepareAndSelectPhoto = createPhotoPreparation({');
    expect(home).toContain('readDimensions: (uri) => new Promise<{ width: number; height: number }>');
    expect(home).toContain('Image.getSize(uri, (imageWidth, imageHeight) => resolve({ width: imageWidth, height: imageHeight }), reject)');
    expect(home).toContain('await selectPickerResult(r, generation, copy.decode)');
    expect(home).toContain('await prepareAndSelectPhoto(asset.uri, asset.width, asset.height');
    expect(home).toContain('asset.exif?.Orientation');
    expect(photoPreparation).toContain('setSelectedPhoto(normalized.dataUrl);');
    expect(home).not.toContain('setPhoto(`data:${a.mimeType || \'image/jpeg\'};base64,${a.base64}`)');
  });

  it('invalidates a pending visual concept before the shared preparation helper can await', () => {
    const preparation = photoPreparation;
    const start = preparation.indexOf('async function prepareAndSelectPhoto(');
    const end = preparation.indexOf('\n\n  return prepareAndSelectPhoto', start);
    const body = preparation.slice(start, end);
    const invalidation = body.indexOf('options.onBegin();');
    const firstAwait = body.indexOf('await normalizePickerImageAsset');

    expect(invalidation).toBeGreaterThanOrEqual(0);
    expect(firstAwait).toBeGreaterThan(invalidation);
    expect(body).toContain('if (generation !== options.photoGeneration.current) return;');
    expect(home).toContain('redesignControllerRef.current?.abort();');
    expect(home).toContain("onBegin: () => {\n      cancelRedesign();");
  });

  it('routes network failures to the offline panel with a retry for the same intent', () => {
    expect(home).toContain("import { requestFailureKind } from '../src/ui/requestFailure';");
    expect(home).toContain('const kind = requestFailureKind(error);');
    expect(home).toContain('kind,');
    expect(home).toContain("title: analysisFailureTitle(error, kind)");
    expect(home).toContain("description: kind === 'offline'");
    expect(home).toContain('void analyze(intent, idempotencyKey, refinement, refinementTarget, true);');
  });

  it('routes exhausted camera and gallery permissions to the permission-denied panel', () => {
    expect(home).toContain("kind: 'permission-denied'");
    expect(home).toContain("actionLabel: openSettings ? 'OPEN SETTINGS' : 'TRY AGAIN'");
    expect(home).toContain('if (openSettings) void Linking.openSettings();');
    expect(home).toContain('void pickPhoto(source);');
    expect(home).toContain("permissionNotice(copy, decision === 'open_settings'");
  });

  it('uses the shared panel for recoverable visual rendering failures', () => {
    expect(home).toContain("title: 'Visual concept failed'");
    expect(home).toContain('void createVisualConcept(true);');
    expect(home).toContain('const noticePanel = notice ? (');
    expect(home).toContain('<StatePanel');
  });
});
