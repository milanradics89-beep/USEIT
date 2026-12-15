import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const home = readFileSync(new URL('../../app/index.tsx', import.meta.url), 'utf8');
const analysisFlow = readFileSync(new URL('./useHomeAnalysisFlow.ts', import.meta.url), 'utf8');

describe('USEIT Home recovery-state integration', () => {
  it('wires a single-flight abortable analysis request into the extracted dispatch flow', () => {
    expect(home).toContain("import { useHomeAnalysisFlow } from '../src/ui/useHomeAnalysisFlow';");
    expect(home).toContain('const analysisFlow = useHomeAnalysisFlow({');
    expect(home).toContain('const { outcomeGate, analysisRequestIdRef, cancelAnalysis, requestAnalysis } = analysisFlow;');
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

  it('describes analysis cancellation as stopping local waiting, not server work', () => {
    expect(home).toContain("actionLabel={busy ? 'STOP WAITING' : 'CANCEL VISUAL CONCEPT'}");
    expect(home).toContain('USEIT is waiting for the result. Stopping here only stops waiting on this device; the AI service may continue work it has already accepted.');
    expect(home).toContain('Stops waiting on this device. The AI service may still be processing the request.');
    expect(analysisFlow).toContain('outcomeGate.markOutcomeUnknown();');
    expect(analysisFlow).toContain('resolvePersistedOutcome: markOutcomeResolved');
    expect(home).toContain("import { useHomePhotoPickerRecovery } from '../src/ui/useHomePhotoPickerRecovery';");
    expect(home).toContain('useHomePhotoPickerRecovery(photoGeneration, prepareAndSelectPhoto, setNotice);');
    expect(analysisFlow).toContain('persistDispatchIntent(operationId, confirmedAdditional, sameOperationRetry)');
    expect(analysisFlow).toContain('onConfirmationRequired: () => requestConfirmation(() => {');
    expect(home).toContain('if (!outcomeGate.ready) return <AnalysisJournalStartupScreen error={outcomeGate.journalError} onRetry={outcomeGate.reloadJournal} />;');
    expect(analysisFlow).toContain('persistDispatchIntent: outcomeGate.persistDispatchIntent');
    expect(home).toContain('confirmationVisible={outcomeGate.confirmationVisible}');
    expect(home).toContain('<AnalysisOutcomeConfirmation onConfirm={props.onConfirmAnalysis} onCancel={props.onCancelAnalysisConfirmation} />');
  });

  it('routes new analysis requests through the duplicate-cost confirmation gate', () => {
    expect(analysisFlow).toContain('useGuardedAnalysisRequest(analyze, outcomeGate.requestAnalysis)');
    expect(analysisFlow).toContain('outcomeGate.markOutcomeUnknown');
    expect(analysisFlow).toContain('outcomeGate.markOutcomeResolved');
    expect(analysisFlow).toContain('outcomeGate.requireConfirmation');
    expect(analysisFlow).toContain('requestSameOperationRetry: (intent, key, refinement, target) =>');
    expect(analysisFlow).toContain('guardedAnalysisRetryRef.current = (intent, key, refinement, target) => requestAnalysis(intent, key, refinement, target, true);');
  });

  it('keeps the process-scoped outcome marker when Home unmounts during an active request', () => {
    const start = analysisFlow.indexOf('useEffect(() => () => {');
    const end = analysisFlow.indexOf('\n  function cancelAnalysis()', start);
    const cleanup = analysisFlow.slice(start, end);
    const markUnknown = cleanup.indexOf('outcomeGate.markOutcomeUnknown()');
    const abort = cleanup.indexOf('analysisControllerRef.current?.abort()');

    expect(markUnknown).toBeGreaterThanOrEqual(0);
    expect(abort).toBeGreaterThan(markUnknown);
    expect(cleanup).toContain('if (analysisControllerRef.current) outcomeGate.markOutcomeUnknown();');
  });

  it('blocks the photo flow behind an explicit confirmation panel on every platform', () => {
    expect(home).toContain('function AnalysisOutcomeConfirmation({ onConfirm, onCancel }');
    expect(home).toContain('{confirmationVisible ? (');
    expect(home).toContain('<AnalysisOutcomeConfirmation onConfirm={props.onConfirmAnalysis} onCancel={props.onCancelAnalysisConfirmation} />');
    expect(home).toContain('accessibilityLabel="Start new analysis"');
    expect(home).toContain('accessibilityLabel="Not now"');
  });

  it('routes network failures to the offline panel with a retry for the same intent', () => {
    expect(analysisFlow).toContain("import { requestFailureKind } from './requestFailure';");
    expect(analysisFlow).toContain('const kind = requestFailureKind(error);');
    expect(analysisFlow).toContain('kind,');
    expect(analysisFlow).toContain('title: analysisFailureTitle(error, kind)');
    expect(analysisFlow).toContain("description: kind === 'offline'");
    expect(analysisFlow).toContain('requestSameOperationRetry(intent, idempotencyKey, refinement, refinementTarget);');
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
