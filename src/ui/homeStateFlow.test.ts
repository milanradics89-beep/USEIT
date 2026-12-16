import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const home = readFileSync(new URL('../../app/index.tsx', import.meta.url), 'utf8');

describe('USEIT Home recovery-state integration', () => {
  it('delegates Home photo-state mutations to one callback factory', () => {
    expect(home).toContain('const callbacks = createHomePhotoCallbacks({');
    expect(home).toContain('const { backToResult, switchMode, setSelectedPhoto, onBeginPhotoPreparation, reset, onComplete } = callbacks;');
    expect(home).toContain('onBegin: onBeginPhotoPreparation');
    expect(home).toContain('onComplete,');
  });

  it('wires a single-flight abortable analysis request into the extracted dispatch flow', () => {
    expect(home).toContain('if (analysisControllerRef.current) return;');
    expect(home).toContain('analysisControllerRef.current?.abort();');
    expect(home).toContain("import { executeAnalysisRequestFlow } from '../src/ui/analysisRequestFlow';");
    expect(home).toContain('const isCurrent = () => !controller.signal.aborted && requestId === analysisRequestIdRef.current;');
    expect(home).toContain('await executeAnalysisRequestFlow({');
    expect(home).toContain('request: () => analyzeForConsumer(');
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
    const begin = home.slice(
      home.indexOf('function onBeginPhotoPreparation() {'),
      home.indexOf('\n  function reset()', home.indexOf('function onBeginPhotoPreparation() {')),
    );
    expect(begin).toContain('options.cancelRedesign();');
    expect(begin).toContain('options.cancelAnalysis();');
  });

  it('describes analysis cancellation as stopping local waiting, not server work', () => {
    expect(home).toContain("actionLabel={busy ? 'STOP WAITING' : 'CANCEL VISUAL CONCEPT'}");
    expect(home).toContain('USEIT is waiting for the result. Stopping here only stops waiting on this device; the AI service may continue work it has already accepted.');
    expect(home).toContain('Stops waiting on this device. The AI service may still be processing the request.');
    expect(home).toContain('markOutcomeUnknown();');
    expect(home).toContain('resolvePersistedOutcome: markOutcomeResolved');
    expect(home).toContain("import { useHomePhotoPickerRecovery } from '../src/ui/useHomePhotoPickerRecovery';");
    expect(home).toContain('useHomePhotoPickerRecovery(photoGeneration, prepareAndSelectPhoto, setNotice);');
    expect(home).toContain('persistDispatchIntent: () => persistDispatchIntent(operationId, confirmedAdditional, sameOperationRetry)');
    expect(home).toContain('request: () => analyzeForConsumer(');
    expect(home).toContain('onConfirmationRequired: (reason) => requestConfirmation(() => {');
    expect(home).toContain('if (!outcomeGate.ready) return <AnalysisJournalStartupScreen error={outcomeGate.journalError} onRetry={outcomeGate.reloadJournal} />;');
    expect(home).toContain('persistDispatchIntent: outcomeGate.persistDispatchIntent');
    expect(home).toContain('confirmationVisible={outcomeGate.confirmationVisible}');
    expect(home).toContain('<AnalysisOutcomeConfirmation onConfirm={props.onConfirmAnalysis} onCancel={props.onCancelAnalysisConfirmation} />');
  });

  it('routes new analysis requests through the duplicate-cost confirmation gate', () => {
    expect(home).toContain("import { useAnalysisOutcomeGate } from '../src/ui/analysisOutcomeGate';");
    expect(home).toContain('useGuardedAnalysisRequest(analyze, outcomeGate.requestAnalysis)');
    expect(home).toContain('markOutcomeUnknown: outcomeGate.markOutcomeUnknown');
    expect(home).toContain('markOutcomeResolved: outcomeGate.markOutcomeResolved');
    expect(home).toContain('requestConfirmation: outcomeGate.requireConfirmation');
    expect(home).toContain('guardedAnalysisRetryRef.current = (intent, key, refinement, target) => requestAnalysis(intent, key, refinement, target, true);');
    expect(home).toContain('requestConfirmedFreshAnalysis: (intent, refinement, target) => guardedAnalysisFreshRef.current(intent, refinement, target),');
    expect(home).toContain('guardedAnalysisFreshRef.current = requestConfirmedFreshAnalysis;');
    expect(home).toContain('requestConfirmedFreshAnalysis(intent, refinement, refinementTarget);');
    expect(home).toContain('requestSameOperationRetry: (intent, key, refinement, target) => guardedAnalysisRetryRef.current(intent, key, refinement, target)');
  });

  it('keeps the process-scoped outcome marker when Home unmounts during an active request', () => {
    const start = home.indexOf('useEffect(() => () => {');
    const end = home.indexOf('\n  function cancelAnalysis()', start);
    const cleanup = home.slice(start, end);
    const markUnknown = cleanup.indexOf('markOutcomeUnknown()');
    const abort = cleanup.indexOf('analysisControllerRef.current?.abort()');

    expect(markUnknown).toBeGreaterThanOrEqual(0);
    expect(abort).toBeGreaterThan(markUnknown);
    expect(cleanup).toContain('if (analysisControllerRef.current) markOutcomeUnknown();');
  });

  it('blocks the photo flow behind an explicit confirmation panel on every platform', () => {
    expect(home).toContain('function AnalysisOutcomeConfirmation({ onConfirm, onCancel }');
    expect(home).toContain('{confirmationVisible ? (');
    expect(home).toContain('<AnalysisOutcomeConfirmation onConfirm={props.onConfirmAnalysis} onCancel={props.onCancelAnalysisConfirmation} />');
    expect(home).toContain('accessibilityLabel="Start new analysis"');
    expect(home).toContain('accessibilityLabel="Not now"');
  });

  it('routes network failures to the offline panel with a retry for the same intent', () => {
    expect(home).toContain("import { requestFailureKind } from '../src/ui/requestFailure';");
    expect(home).toContain('const kind = requestFailureKind(error);');
    expect(home).toContain('kind,');
    expect(home).toContain("title: analysisFailureTitle(error, kind)");
    expect(home).toContain("description: kind === 'offline'");
    expect(home).toContain('requestSameOperationRetry(intent, idempotencyKey, refinement, refinementTarget);');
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
    expect(home).toContain('const noticePanel = <NoticePanel notice={notice} />;');
    expect(home).toContain('<StatePanel');
  });
});
