export type AnalysisRequestFlowOutcome = 'completed' | 'completed-unresolved' | 'failed' | 'stale';

export async function executeAnalysisRequestFlow<TResponse>({
  isCurrent,
  persistDispatchIntent,
  request,
  resolvePersistedOutcome,
  onSuccess,
  onUnknownOutcome,
  onResolveFailure,
}: {
  isCurrent: () => boolean;
  persistDispatchIntent: () => Promise<void>;
  request: () => Promise<TResponse>;
  resolvePersistedOutcome: () => Promise<void>;
  onSuccess: (response: TResponse) => void;
  onUnknownOutcome: (error: unknown) => void;
  onResolveFailure: () => void;
}): Promise<AnalysisRequestFlowOutcome> {
  try {
    await persistDispatchIntent();
    if (!isCurrent()) return 'stale';

    const response = await request();
    if (!isCurrent()) return 'stale';

    let resolved = true;
    try {
      await resolvePersistedOutcome();
    } catch {
      resolved = false;
    }

    onSuccess(response);
    if (!resolved) onResolveFailure();
    return resolved ? 'completed' : 'completed-unresolved';
  } catch (error) {
    if (!isCurrent()) return 'stale';
    onUnknownOutcome(error);
    return 'failed';
  }
}
