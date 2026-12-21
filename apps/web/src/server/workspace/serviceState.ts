/** What a service run reports to the Run page; `diagnostics` reads these fields. */
type ServiceRun = {
    paused?: boolean;
    gaveUpAt?: number | null;
    faultCount?: number;
    error: boolean;
    active: boolean;
    updated: number | null;
    release?: string;
    ready: boolean;
    recoveries: number;
};

/**
 * A service's state on the Run page (OPS-59). A run whose last attempt failed is Crashed; Vizzy
 * restarts it from its checkpoint, and `restarts` counts those restarts.
 */
export function serviceState(
    run: ServiceRun | undefined,
    config: { mode?: string },
    onWalls: boolean,
    release: string | undefined
) {
    const status = run?.paused
        ? 'Paused'
        : config.mode === 'demand' && !onWalls
          ? 'Waiting for display'
          : run?.gaveUpAt
            ? 'Stopped after repeated failures'
            : run?.error && run.faultCount
              ? 'Retrying'
              : run?.error
                ? 'Crashed'
                : !run?.active
                  ? run?.updated
                      ? 'Stopped responding'
                      : 'Waiting for a free server slot'
                  : run.release !== release || !run.ready
                    ? 'Starting'
                    : 'Running';
    return { status, restarts: run?.recoveries ?? 0 };
}
