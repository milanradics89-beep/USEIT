import React from 'react';
import { StatePanel } from './components';

type HomeRecoveryGateProps = React.PropsWithChildren<{
  recoveryPending: boolean;
  preparing: boolean;
  onCancel: () => void;
}>;

/**
 * Keeps camera/gallery controls hidden while Android restores an interrupted
 * picker result, and gives photo preparation one consistent accessible cancel
 * action. The children become visible only after both phases have settled.
 */
export function HomeRecoveryGate({
  recoveryPending,
  preparing,
  onCancel,
  children,
}: HomeRecoveryGateProps) {
  if (recoveryPending) {
    return (
      <StatePanel
        kind="loading"
        title="Checking photo selection"
        description="USEIT is checking whether Android has a photo selection to restore."
      />
    );
  }

  if (preparing) {
    return (
      <StatePanel
        kind="loading"
        title="Preparing your photo"
        description="Preparing the selected photo on this device."
        actionLabel="CANCEL"
        actionAccessibilityHint="Stops photo preparation and returns to the camera and gallery options."
        onAction={onCancel}
      />
    );
  }

  return <>{children}</>;
}
