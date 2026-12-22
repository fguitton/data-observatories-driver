import { Button } from '@repo/ui/components/button';
import { useState, useSyncExternalStore } from 'react';

import {
    type DeviceKind,
    forgetBrokenIdentity,
    identityFailure,
    observeIdentity
} from '~/lib/deviceIdentity';

const PROBLEM = {
    insecure: [
        'This screen needs a secure address',
        'Open Vizzy over HTTPS in a browser that supports secure device keys.'
    ],
    storage: [
        'This browser cannot keep the screen’s key',
        'Allow site storage for Vizzy and leave private browsing, then reload.'
    ],
    several: [
        'This browser holds several screen identities',
        'Open the address this screen was set up with, or use a separate browser profile for each screen.'
    ],
    unreadable: [
        'This screen’s identity can’t be read',
        'Reload. If it happens again, enrol this screen again and forget its old entry in Operations.'
    ]
} as const;

export function useDeviceRecovery(kind: DeviceKind) {
    const problem = useSyncExternalStore(
        observeIdentity,
        () => identityFailure(kind),
        () => undefined
    );
    const [error, setError] = useState('');
    if (!problem) return null;
    const [title, message] = PROBLEM[problem];
    return (
        <div
            role="alert"
            className="grid h-full place-content-center justify-items-center gap-5 bg-bg px-8 text-center text-text"
        >
            <h2 className="text-title">{title}</h2>
            <p className="max-w-lg">{error || message}</p>
            <Button onClick={() => location.reload()}>Reload</Button>
            {problem === 'unreadable' && (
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
