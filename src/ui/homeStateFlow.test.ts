import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const home = readFileSync(new URL('../../app/index.tsx', import.meta.url), 'utf8');
const recoveryHook = readFileSync(new URL('../core/intelligence/usePendingImagePickerRecovery.ts', import.meta.url), 'utf8');

describe('USEIT Home recovery-state integration', () => {
  it('blocks the very first Android render before the pending-result effect runs', () => {
    expect(home).toMatch(/import\s*{[^}]*\bPlatform\b[^}]*}\s*from 'react-native';/s);
    expect(home).toContain("const [recoveringPhoto, setRecoveringPhoto] = useState(Platform.OS === 'android');");
  });

  it('keeps the first Android screen blocked until pending-result recovery settles', () => {
    expect(home).toContain("const [recoveringPhoto, setRecoveringPhoto] = useState(Platform.OS === 'android');");
    const startBlocking = recoveryHook.indexOf('optionsRef.current.onRecoveryState(true);');
    const startRead = recoveryHook.indexOf('void recoverPendingImagePickerResult({');
    const finishRead = recoveryHook.indexOf('.finally(() => {', startRead);
    expect(startBlocking).toBeGreaterThanOrEqual(0);
    expect(startRead).toBeGreaterThan(startBlocking);
    expect(finishRead).toBeGreaterThan(startRead);
    expect(recoveryHook).toContain('if (active) optionsRef.current.onRecoveryState(false);');
  });

  it('delegates recovery visibility and cancellation to the tested HomeRecoveryGate', () => {
    expect(home).toContain("import { HomeRecoveryGate } from '../src/ui/HomeRecoveryGate';");
    expect(home).toContain('<HomeRecoveryGate recoveryPending={recoveryPending} preparing={preparing} onCancel={reset}>');
    expect(home).toContain('</HomeRecoveryGate>');
    expect(home).toContain('photoGeneration.current += 1;');
  });

  it('wires Android recovery through the shared photo preparation and error path', () => {
    expect(home).toContain('useHomePendingImagePickerRecovery(photoGeneration, prepareAndSelectPhoto, setRecoveringPhoto, setNotice);');
    expect(home).toContain('onConcept={createOptionalConceptAction(completedMode, redesign, redesignKeyRef.current, createVisualConcept)}');
    expect(home).toContain('function createOptionalConceptAction(');
    expect(recoveryHook).toContain("USEIT could not restore the photo selected before Android restarted the activity.");
    expect(recoveryHook).toContain("title: 'Photo could not be restored'");
    expect(recoveryHook).toContain('onRecoveryState,');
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
    const end = home.indexOf('\n  const reset =', start);
    const preparation = home.slice(start, end);
    const invalidation = preparation.indexOf('onBegin();');
    const firstAwait = preparation.indexOf('await ');

    expect(invalidation).toBeGreaterThanOrEqual(0);
    expect(firstAwait).toBeGreaterThan(invalidation);
    expect(home).toContain('redesignControllerRef.current?.abort();');
    expect(home).toContain('onBegin: () => {\n      cancelRedesign();');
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
