import { describe, expect, it, vi } from 'vitest';
import { executeAnalysisRequestFlow } from './analysisRequestFlow';

function createFlowHarness() {
  const events: string[] = [];
  let current = true;
  const response = { id: 'analysis-result' };
  const handlers = {
    isCurrent: () => current,
    persistDispatchIntent: vi.fn(async () => { events.push('persist'); }),
    request: vi.fn(async () => { events.push('request'); return response; }),
    resolvePersistedOutcome: vi.fn(async () => { events.push('resolve'); }),
    onSuccess: vi.fn(() => { events.push('success'); }),
    onUnknownOutcome: vi.fn(() => { events.push('unknown'); }),
    onResolveFailure: vi.fn(() => { events.push('resolve-failure'); }),
  };
  return { events, response, handlers, setCurrent(value: boolean) { current = value; } };
}

describe('analysis request dispatch flow', () => {
  it('persists before dispatch and resolves before displaying the result', async () => {
    const h = createFlowHarness();
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('completed');
    expect(h.events).toEqual(['persist', 'request', 'resolve', 'success']);
    expect(h.handlers.onSuccess).toHaveBeenCalledWith(h.response);
  });

  it('does not dispatch when cancellation makes the request stale during journal persistence', async () => {
    const h = createFlowHarness();
    h.handlers.persistDispatchIntent.mockImplementationOnce(async () => {
      h.events.push('persist');
      h.setCurrent(false);
    });
    const outcome = await executeAnalysisRequestFlow(h.handlers);
    expect(outcome).toBe('stale');
    expect(h.events).toEqual(['persist']);
    expect(h.handlers.request).not.toHaveBeenCalled();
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

  it('shows a completed result but preserves uncertainty if the resolved tombstone cannot be written', async () => {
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
