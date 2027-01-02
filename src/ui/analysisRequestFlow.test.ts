import { describe, expect, it, vi } from 'vitest';
import { AnalysisConfirmationRequiredError } from '../core/intelligence/analysisOperationJournal';
import { SameOperationRetryWindowExpiredError } from '../core/intelligence/retryEligibility';
import { executeAnalysisRequestFlow } from './analysisRequestFlow';

function createFlowHarness() {
  const events: string[] = [];
  let current = true;
  const response = { id: 'analysis-result' };
  const handlers = {
    isCurrent: () => current,
    persistDispatchIntent: vi.fn(async () => { events.push('persist'); return 'operation-1'; }),
    resolvePreDispatchIntentOnStale: false as boolean,
    request: vi.fn(async () => { events.push('request'); return response; }),
    resolvePersistedOutcome: vi.fn(async () => { events.push('resolve'); }),
    onSuccess: vi.fn(() => { events.push('success'); }),
    onUnknownOutcome: vi.fn(() => { events.push('unknown'); }),
    onResolveFailure: vi.fn(() => { events.push('resolve-failure'); }),
    onConfirmationRequired: vi.fn((reason: string) => { events.push('confirmation-required:' + reason); }),
  };
  return { events, response, handlers, setCurrent(value: boolean) { current = value; } };
}

describe('analysis request dispatch flow', () => {
  it('persists before dispatch and resolves only the matching operation before displaying the result', async () => {
    const h = createFlowHarness();
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('completed');
    expect(h.events).toEqual(['persist', 'request', 'resolve', 'success']);
    expect(h.handlers.resolvePersistedOutcome).toHaveBeenCalledWith('operation-1');
    expect(h.handlers.onSuccess).toHaveBeenCalledWith(h.response);
  });

  it('clears a new persisted intent when cancellation occurs before request dispatch', async () => {
    const h = createFlowHarness();
    h.handlers.resolvePreDispatchIntentOnStale = true;
    h.handlers.persistDispatchIntent.mockImplementationOnce(async () => {
      h.events.push('persist');
      h.setCurrent(false);
      return 'operation-1';
    });
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('stale');
    expect(h.events).toEqual(['persist', 'resolve']);
    expect(h.handlers.resolvePersistedOutcome).toHaveBeenCalledWith('operation-1');
    expect(h.handlers.request).not.toHaveBeenCalled();
    expect(h.handlers.onSuccess).not.toHaveBeenCalled();
  });

  it('keeps the existing operation unresolved when a same-operation retry is cancelled before redispatch', async () => {
    const h = createFlowHarness();
    h.handlers.resolvePreDispatchIntentOnStale = false;
    h.handlers.persistDispatchIntent.mockImplementationOnce(async () => {
      h.events.push('persist-existing-retry');
      h.setCurrent(false);
      return 'operation-original';
    });
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('stale');
    expect(h.events).toEqual(['persist-existing-retry']);
    expect(h.handlers.resolvePersistedOutcome).not.toHaveBeenCalled();
    expect(h.handlers.request).not.toHaveBeenCalled();
  });

  it('leaves the pre-dispatch intent pending when the local cleanup write fails', async () => {
    const h = createFlowHarness();
    h.handlers.resolvePreDispatchIntentOnStale = true;
    h.handlers.persistDispatchIntent.mockImplementationOnce(async () => {
      h.events.push('persist');
      h.setCurrent(false);
      return 'operation-1';
    });
    h.handlers.resolvePersistedOutcome.mockImplementationOnce(async () => {
      h.events.push('resolve');
      throw new Error('disk full');
    });

    const outcome = await executeAnalysisRequestFlow(h.handlers);

    expect(outcome).toBe('stale');
    expect(h.events).toEqual(['persist', 'resolve']);
    expect(h.handlers.request).not.toHaveBeenCalled();
    expect(h.handlers.onSuccess).not.toHaveBeenCalled();
  });

  it('does not resolve or render a result after the response becomes stale', async () => {
    const h = createFlowHarness();
    h.handlers.request.mockImplementationOnce(async () => {
      h.events.push('request');
      h.setCurrent(false);
      return h.response;
    });
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('stale');
    expect(h.handlers.resolvePersistedOutcome).not.toHaveBeenCalled();
    expect(h.handlers.onSuccess).not.toHaveBeenCalled();
  });

  it('keeps the operation unknown when the request fails', async () => {
    const h = createFlowHarness();
    const error = new Error('network timeout');
    h.handlers.request.mockRejectedValueOnce(error);
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('failed');
    expect(h.handlers.onUnknownOutcome).toHaveBeenCalledWith(error);
    expect(h.handlers.onSuccess).not.toHaveBeenCalled();
  });

  it('does not dispatch when the journal cannot be written', async () => {
    const h = createFlowHarness();
    const error = new Error('disk full');
    h.handlers.persistDispatchIntent.mockRejectedValueOnce(error);
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('failed');
    expect(h.handlers.request).not.toHaveBeenCalled();
    expect(h.handlers.onUnknownOutcome).toHaveBeenCalledWith(error);
  });

  it('asks for confirmation when another tab has recorded an unresolved operation', async () => {
    const h = createFlowHarness();
    h.handlers.persistDispatchIntent.mockRejectedValueOnce(new AnalysisConfirmationRequiredError());
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('confirmation-required');
    expect(h.events).toEqual(['confirmation-required:unresolved-operation']);
    expect(h.handlers.onConfirmationRequired).toHaveBeenCalledWith('unresolved-operation');
    expect(h.handlers.onConfirmationRequired).toHaveBeenCalledOnce();
    expect(h.handlers.request).not.toHaveBeenCalled();
    expect(h.handlers.onUnknownOutcome).not.toHaveBeenCalled();
  });

  it('does not publish a result when cancellation occurs during the durable resolution write', async () => {
    const h = createFlowHarness();
    let release!: () => void;
    let entered!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    h.handlers.resolvePersistedOutcome.mockImplementationOnce(async () => {
      h.events.push('resolve');
      entered();
      await waiting;
    });
    const pending = executeAnalysisRequestFlow(h.handlers);
    await started;
    h.setCurrent(false);
    release();
    const outcome = await pending;
    expect(outcome).toBe('stale');
    expect(h.handlers.onSuccess).not.toHaveBeenCalled();
    expect(h.handlers.onResolveFailure).not.toHaveBeenCalled();
  });

  it('requests fresh confirmation when a same-operation retry window expires before POST', async () => {
    const h = createFlowHarness();
    h.handlers.request.mockRejectedValueOnce(new SameOperationRetryWindowExpiredError());
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('confirmation-required');
    expect(h.handlers.onConfirmationRequired).toHaveBeenCalledWith('retry-window-expired');
    expect(h.handlers.onUnknownOutcome).not.toHaveBeenCalled();
    expect(h.handlers.onSuccess).not.toHaveBeenCalled();
  });

  it('shows a completed result but preserves uncertainty if the matching tombstone cannot be written', async () => {
    const h = createFlowHarness();
    h.handlers.resolvePersistedOutcome.mockImplementationOnce(async () => {
      h.events.push('resolve');
      throw new Error('disk full');
    });
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('completed-unresolved');
    expect(h.events).toEqual(['persist', 'request', 'resolve', 'success', 'resolve-failure']);
    expect(h.handlers.onSuccess).toHaveBeenCalledWith(h.response);
    expect(h.handlers.onResolveFailure).toHaveBeenCalledOnce();
  });

  it('does not convert a stale request failure into a second user-facing failure', async () => {
    const h = createFlowHarness();
    h.handlers.request.mockImplementationOnce(async () => {
      h.setCurrent(false);
      throw new Error('aborted');
    });
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('stale');
    expect(h.handlers.onUnknownOutcome).not.toHaveBeenCalled();
  });
});
