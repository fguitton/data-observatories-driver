import { useCallback, useEffect, useState } from 'react';

import { QrCode } from '~/components/QrCode';
import { type DeviceKind, getOrCreateDeviceIdentity } from '~/lib/deviceIdentity';

export function EnrolmentCode({
    kind,
    deviceId,
    wall,
    ...size
}: {
    kind: DeviceKind;
    deviceId: string | null;
    wall?: string | null;
    width: number;
    height: number;
    className: string;
}) {
    const [value, setValue] = useState<string | null>(null);
    const [error, setError] = useState('');
    const drawError = useCallback(
        () => setError('Cannot draw the enrolment code. Reload this device.'),
        []
    );
    useEffect(() => {
        let cancelled = false;
        if (!deviceId) return;
        void getOrCreateDeviceIdentity(kind)
            .then((identity) => identity.signPayload(deviceId))
            .then((sig) => {
                if (!cancelled) setValue(JSON.stringify({ did: deviceId, sig, wall }));
            })
            .catch(() => {
                if (!cancelled)
                    setError(
                        'Cannot sign the enrolment code. Check browser storage and reload this device.'
                    );
            });
        return () => {
            cancelled = true;
        };
    }, [deviceId, kind, wall]);
    if (error)
        return (
            <p role="alert" className="text-body">
                {error}
            </p>
        );
    return (
        <QrCode
            value={value}
            alt="Enrolment code"
            onDrawError={drawError}
            // Not shown on screen; tests read which device the code names.
            data-device-id={deviceId ?? undefined}
            {...size}
        />
    );
}
