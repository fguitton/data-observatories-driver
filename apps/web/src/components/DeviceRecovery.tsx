import { Button } from '@repo/ui/components/button';
import { useState, useSyncExternalStore } from 'react';

import {
    type DeviceKind,
    forgetBrokenIdentity,
    identityFailure,
    observeIdentity
} from '~/lib/deviceIdentity';

export function useDeviceRecovery(kind: DeviceKind) {
    const message = useSyncExternalStore(
        observeIdentity,
        () => identityFailure(kind),
        () => undefined
    );
    const [error, setError] = useState('');
    if (!message) return null;
    return (
        <div
            role="alert"
            className="grid h-full place-content-center justify-items-center gap-5 bg-bg px-8 text-center text-text"
        >
            <h2 className="text-title">This screen’s identity can’t be read</h2>
            <p className="max-w-lg">{error || message}</p>
            <Button onClick={() => location.reload()}>Reload</Button>
            {window.isSecureContext && window.crypto?.subtle && (
                <Button
                    variant="outline"
                    onClick={async () => {
                        if (
                            !window.confirm(
                                'Replace this device identity? An operator will need to approve the new device and retire the old one.'
                            )
                        )
                            return;
                        try {
                            await forgetBrokenIdentity(kind);
                            location.reload();
                        } catch {
                            setError(
                                'Could not replace this identity. Check storage, the original address and the installed Vizzy version.'
                            );
                        }
                    }}
                >
                    Enrol again
                </Button>
            )}
        </div>
    );
}
