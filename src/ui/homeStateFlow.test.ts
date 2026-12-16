import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const home = readFileSync(new URL('../../app/index.tsx', import.meta.url), 'utf8');
const recoveryHook = readFileSync(new URL('../core/intelligence/usePendingImagePickerRecovery.ts', import.meta.url), 'utf8');

describe('USEIT Home recovery-state integration', () => {
  it('delegates Home photo-state mutations to one callback factory', () => {
    expect(home).toContain('const callbacks = createHomePhotoCallbacks({');
    expect(home).toContain('const { backToResult, switchMode, setSelectedPhoto, onBeginPhotoPreparation, reset, onComplete } = callbacks;');
    expect(home).toContain('onBegin: onBeginPhotoPreparation');
    const beginStart = home.indexOf('function onBeginPhotoPreparation() {');
    const beginEnd = home.indexOf('\n  function reset()', beginStart);
    const begin = home.slice(beginStart, beginEnd);
    expect(begin).toContain('options.cancelRedesign();');
    expect(begin).toContain('options.cancelAnalysis();');
    expect(home).toContain('onComplete,');
  });

  it('blocks the very first Android render before the pending-result effect runs', () => {
    expect(home).toMatch(/import\s*\{[\s\S]*?\bPlatform\b[\s\S]*?\}\s*from 'react-native';/);
    expect(home).toContain("const [recoveringPhoto, setRecoveringPhoto] = useState(Platform.OS === 'android');");
  });

  it('clears only the native recovery phase before photo preparation begins', () => {
    const completeNativeRead = recoveryHook.indexOf('current.onRecoveryState(false);');
    const beginPhotoPreparation = recoveryHook.indexOf('await current.prepareImage(asset);');
    expect(completeNativeRead).toBeGreaterThanOrEqual(0);
    expect(beginPhotoPreparation).toBeGreaterThan(completeNativeRead);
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
    expect(home).toContain("import { normalizeImageAsset, resolveVisualDimensions } from '../src/core/intelligence/imageNormalization';");
    expect(home).toContain('await selectPickerResult(r, generation, copy.decode)');
    expect(home).toContain('await prepareAndSelectPhoto(asset.uri, asset.width, asset.height');
    expect(home).toContain('asset.exif?.Orientation');
    expect(home).toContain('resolveVisualDimensions(dimensions.width, dimensions.height, orientation)');
    expect(home).toContain('const normalized = await normalizeImageAsset(uri, resolvedWidth, resolvedHeight);');
    expect(home).toContain('setSelectedPhoto(normalized.dataUrl);');
    expect(home).not.toContain('setPhoto(`data:${a.mimeType || \'image/jpeg\'};base64,${a.base64}`)');
  });

  it('invalidates a pending visual concept before photo preparation can await', () => {
    const start = home.indexOf('async function prepareAndSelectPhoto(');
    const end = home.indexOf('\n  const pickPhoto =', start);
    const preparation = home.slice(start, end);
    const invalidation = preparation.indexOf('onBegin();');
    const firstAwait = preparation.indexOf('await ');

    expect(invalidation).toBeGreaterThanOrEqual(0);
    expect(firstAwait).toBeGreaterThan(invalidation);
    expect(home).toContain('redesignControllerRef.current?.abort();');
    expect(home).toContain('onBegin: onBeginPhotoPreparation');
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
