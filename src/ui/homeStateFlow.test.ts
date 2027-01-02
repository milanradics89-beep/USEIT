import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const home = readFileSync(new URL('../../app/index.tsx', import.meta.url), 'utf8');

function sourceSection(start: string, end: string): string {
  const startIndex = home.indexOf(start);
  const endIndex = home.indexOf(end, startIndex + start.length);
  if (startIndex < 0 || endIndex < 0) throw new Error(`Home source section missing: ${start}`);
  return home.slice(startIndex, endIndex);
}

describe('USEIT Home recovery-state integration', () => {
  it('keeps analysis single-flight, abortable and stale-safe across focused helpers', () => {
    const analysis = sourceSection('function createAnalysisRequest(', 'function usePhotoRequestLifetimes(');
    const lifetimes = sourceSection('function usePhotoRequestLifetimes(', 'function useHomeAnalysisRequestFlow(');

    expect(analysis).toContain('if (analysisControllerRef.current) return;');
    expect(analysis).toContain('const isCurrent = () => !controller.signal.aborted && requestId === analysisRequestIdRef.current;');
    expect(analysis).toContain('isCurrent,');
    expect(lifetimes).toContain('analysisControllerRef.current?.abort();');
    expect(lifetimes).toContain('analysisRequestIdRef.current += 1;');
    expect(lifetimes).toContain('markOutcomeUnknown();');
  });

  it('routes camera and gallery images through normalization into one immutable prepared-photo value', () => {
    const preparation = sourceSection('function createPhotoPreparation(', 'function createPhotoPicker(');
    const picker = sourceSection('function createPhotoPicker(', 'function prepareConceptRequest(');

    expect(home).toContain("import { createPreparedPhoto, photoAnalysisDataUrl, photoPreviewSource } from '../src/core/intelligence/preparedPhoto';");
    expect(home).toContain("import type { PreparedPhoto } from '../src/core/intelligence/preparedPhoto';");
    expect(home).toContain('source={photoPreviewSource(photo)}');
    expect(preparation).toContain('await normalizeImageAsset(uri, resolvedWidth, resolvedHeight)');
    expect(preparation).toContain('setSelectedPhoto(createPreparedPhoto(normalized))');
    expect(preparation).toContain('resolveVisualDimensions(dimensions.width, dimensions.height, orientation)');
    expect(picker).toContain('await selectPickerResult(r, generation, copy.decode)');
    expect(picker).toContain('await prepareAndSelectPhoto(asset.uri, asset.width, asset.height');
    expect(picker).toContain('asset.exif?.Orientation');
    expect(home).not.toContain('setPhoto(`data:${a.mimeType || \'image/jpeg\'};base64,${a.base64}`)');
  });

  it('invalidates an in-flight visual concept before photo normalization can await', () => {
    const preparation = sourceSection('function createPhotoPreparation(', 'function createPhotoPicker(');
    const selection = sourceSection('function useHomePhotoSelection(', 'function createHomeModeSwitcher(');
    const invalidation = preparation.indexOf('onBegin();');
    const firstAwait = preparation.indexOf('await ');

    expect(invalidation).toBeGreaterThanOrEqual(0);
    expect(firstAwait).toBeGreaterThan(invalidation);
    expect(selection).toContain('onBegin: () => {');
    expect(selection).toContain('cancelRedesign();');
    expect(selection).toContain('cancelAnalysis();');
  });

  it('surfaces network failures and retries only through the guarded same-operation path', () => {
    const failure = sourceSection('function analysisFailureNotice(', 'function conceptFailureNotice(');
    const analysis = sourceSection('function createAnalysisRequest(', 'function usePhotoRequestLifetimes(');

    expect(home).toContain("import { requestFailureKind } from '../src/ui/requestFailure';");
    expect(failure).toContain('requestFailureKind(error)');
    expect(failure).toContain("title: analysisFailureTitle(error, kind)");
    expect(failure).toContain("description: kind === 'offline'");
    expect(analysis).toContain('requestSameOperationRetry(intent, idempotencyKey, refinement, refinementTarget)');
    expect(analysis).toContain('retryGuard');
    expect(analysis).toContain('executeAnalysisRequestFlow({');
  });

  it('routes exhausted camera and gallery permissions to the permission-denied panel', () => {
    const picker = sourceSection('function createPhotoPicker(', 'function prepareConceptRequest(');
    expect(home).toContain("kind: 'permission-denied'");
    expect(home).toContain("actionLabel: openSettings ? 'OPEN SETTINGS' : 'TRY AGAIN'");
    expect(home).toContain('if (openSettings) void Linking.openSettings();');
    expect(picker).toContain('void pickPhoto(source);');
    expect(picker).toContain("permissionNotice(copy, decision === 'open_settings'");
  });

  it('uses the shared panel for recoverable visual rendering failures', () => {
    const panel = sourceSection('function renderHomeNoticePanel(', 'function createHomeConceptHandler(');
    const concept = sourceSection('function prepareConceptRequest(', 'function createAnalysisRequest(');
    const failure = sourceSection('function conceptFailureNotice(', 'function createPhotoPreparation(');

    expect(panel).toContain('<StatePanel');
    expect(home).toContain('const noticePanel = renderHomeNoticePanel(notice);');
    expect(concept).toContain('void createVisualConcept(true)');
    expect(concept).toContain('conceptFailureNotice(error');
    expect(failure).toContain("title: 'Visual concept failed'");
  });

  it('uses the same prepared JPEG data URL independently for analysis and visual redesign', () => {
    const analysis = sourceSection('request: () => analyzeForConsumer(', 'resolvePersistedOutcome: markOutcomeResolved');
    const redesign = sourceSection('const renderedResult = await api.renderRedesign(', 'if (requestId !== redesignRequestIdRef.current)');

    expect(analysis).toContain('photoAnalysisDataUrl(photo)');
    expect(analysis).not.toContain('normalizeImageAsset(');
    expect(redesign).toContain('photoAnalysisDataUrl(photo)');
    expect(redesign).not.toContain('normalizeImageAsset(');
  });

  it('persists billable analysis intent before provider dispatch and fails closed on journal errors', () => {
    const analysis = sourceSection('function createAnalysisRequest(', 'function usePhotoRequestLifetimes(');
    expect(home).toContain("import { useAnalysisOutcomeGate } from '../src/ui/analysisOutcomeGate';");
    expect(home).toContain("import { executeAnalysisRequestFlow } from '../src/ui/analysisRequestFlow';");
    expect(analysis).toContain('persistDispatchIntent: () => persistDispatchIntent(operationId, confirmedAdditional, sameOperationRetry)');
    expect(analysis).toContain('request: () => analyzeForConsumer(');
    expect(analysis).toContain('onUnknownOutcome: (error) => {');
    expect(analysis).toContain('markOutcomeUnknown();');
    expect(home).toContain('renderAnalysisJournalGate(outcomeGate.ready, outcomeGate.journalError, outcomeGate.reloadJournal');
  });
});
