import { CameraIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import {
    Dialog,
    DialogBody,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle
} from '@repo/ui/components/dialog';
import { cn } from '@repo/ui/lib/utils';
import { useQueryClient } from '@tanstack/react-query';
import type { IDetectedBarcode, IScannerError } from '@yudiel/react-qr-scanner';
import { Suspense, lazy, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { $adminDevicesEnrollBySignature } from '~/server/admin.fns';

import { shortId } from './walls';

type Scan = { id: string; signature: string; wall?: string };
type ScanEvent = { id: string; text: string; ok: boolean; retry?: Scan };

function cameraFailure(kind: IScannerError['kind']) {
    switch (kind) {
        case 'insecure-context':
            return 'Open Operations over HTTPS to use the camera.';
        case 'unsupported':
            return 'This browser does not support camera access. Try another browser or device.';
        case 'permission-denied':
        case 'security':
            return 'Camera access is blocked. Allow the camera for this site in the browser and system settings, then try again.';
        case 'no-camera':
            return 'No camera found. Connect a camera or use a device with one.';
        case 'in-use':
            return 'The camera is busy. Close other apps or tabs using it and try again.';
        case 'overconstrained':
            return 'No camera supports these settings. Try another camera.';
        default:
            return 'The scanner stopped. Check the camera and your connection to Vizzy, then try again.';
    }
}

const Scanner = lazy(async () => {
    const [{ configureQrScannerWasm }, { Scanner: ScannerComponent }] = await Promise.all([
        import('~/lib/qrScannerWasm'),
        import('@yudiel/react-qr-scanner')
    ]);
    configureQrScannerWasm();
    return { default: ScannerComponent };
});

/**
 * A03/enrol: scan each screen's code with the camera to enrol it on this wall. Scanning stays on
 * until Done; camera permission problems say what to do (A03/enrol-blocked).
 */
export function EnrolDevicesDialog({
    wallId,
    wallName,
    onOpenChange
}: {
    wallId: string;
    wallName: string;
    onOpenChange: (open: boolean) => void;
}) {
    const queryClient = useQueryClient();
    const [scanStatus, setScanStatus] = useState('Checking camera access…');
    const [camera, setCamera] = useState<'checking' | 'ready' | 'ask' | 'retry' | 'blocked'>(
        'checking'
    );
    const [scanEvents, setScanEvents] = useState<ScanEvent[]>([]);
    const [busy, setBusy] = useState(false);
    const [qrDetections, setQrDetections] = useState(0);
    const [qrDetectedFlash, setQrDetectedFlash] = useState(false);
    const seen = useRef(new Set<string>());
    const processing = useRef(false);
    const session = useRef(0);
    const qrFlashTimeoutRef = useRef<number | null>(null);

    const startCamera = () => {
        setScanStatus('Scanning. Move from screen to screen.');
        setCamera('ready');
    };

    const cameraError = (kind: IScannerError['kind']) => {
        setCamera(kind === 'insecure-context' || kind === 'unsupported' ? 'blocked' : 'retry');
        setScanStatus(cameraFailure(kind));
    };

    useEffect(() => {
        const current = ++session.current;
        void (async () => {
            if (!window.isSecureContext) return cameraError('insecure-context');
            if (!navigator.mediaDevices?.getUserMedia) return cameraError('unsupported');
            // Some browsers support getUserMedia but cannot query camera permission.
            let permission: PermissionStatus | undefined;
            try {
                permission = await navigator.permissions?.query({
                    name: 'camera' as PermissionName
                });
            } catch {
                /* Ask on the user's click. */
            }
            if (current !== session.current) return;
            if (permission?.state === 'granted') return startCamera();
            if (permission?.state === 'denied') return cameraError('permission-denied');
            setScanStatus('Choose Turn on camera to continue.');
            setCamera('ask');
        })();
        return () => {
            session.current = current + 1;
            if (qrFlashTimeoutRef.current != null) window.clearTimeout(qrFlashTimeoutRef.current);
        };
    }, []);

    const pushEvent = (text: string, ok: boolean, retry?: Scan) => {
        setScanEvents((prev) =>
            [{ id: crypto.randomUUID(), text, ok, retry }, ...prev].slice(0, 20)
        );
    };

    const signalQrDetected = () => {
        setQrDetections((current) => current + 1);
        setQrDetectedFlash(true);
        if (qrFlashTimeoutRef.current != null) {
            window.clearTimeout(qrFlashTimeoutRef.current);
        }
        qrFlashTimeoutRef.current = window.setTimeout(() => {
            setQrDetectedFlash(false);
            qrFlashTimeoutRef.current = null;
        }, 1200);
    };

    const parsePayload = (raw: string): Scan | null => {
        try {
            const { did, sig, wall } = JSON.parse(raw);
            if (
                typeof did !== 'string' ||
                !/^[a-f0-9]{24}$/i.test(did) ||
                typeof sig !== 'string' ||
                !/^[a-zA-Z0-9_-]{86}$/.test(sig)
            )
                return null;
            return { id: did, signature: sig, wall: typeof wall === 'string' ? wall : undefined };
        } catch {
            return null;
        }
    };

    const enrol = async (payload: Scan) => {
        if (processing.current) return;
        const current = session.current;
        const label = shortId(payload.id);
        // A wall screen reconnects to the address in its URL. Avoid assigning it
        // somewhere it cannot rejoin. The hint never authorises an assignment.
        if (payload.wall && payload.wall !== wallId) {
            const message =
                'This screen is open for a different display. Check its address or switch displays in Operations.';
            setScanStatus(message);
            pushEvent(label + ' · ' + message, false);
            return;
        }
        processing.current = true;
        setBusy(true);
        setScanStatus('Enrolling ' + label + '…');
        setScanEvents((events) => events.filter((event) => event.retry?.id !== payload.id));
        try {
            const result = await $adminDevicesEnrollBySignature({
                data: { id: payload.id, signature: payload.signature, wallId }
            });
            if (result.ok) {
                void queryClient.invalidateQueries({ queryKey: ['admin', 'devices'] });
                void queryClient.invalidateQueries({ queryKey: ['admin', 'walls'] });
            }
            if (current !== session.current) return;
            if (!result.ok) {
                setScanStatus(result.message);
                pushEvent(label + ' · ' + result.message, false);
                return;
            }
            pushEvent('Enrolled ' + label, true);
            setScanStatus('Enrolled. If the device does not reconnect, reload it.');
            toast.success('Device ' + label + ' enrolled');
        } catch {
            if (current !== session.current) return;
            const message = navigator.onLine
                ? 'Vizzy could not confirm enrolment. Check your sign-in and permission to manage devices, then retry.'
                : 'You are offline. Reconnect and retry this code.';
            setScanStatus(message);
            pushEvent(label + ' · ' + message, false, payload);
        } finally {
            if (current === session.current) {
                processing.current = false;
                setBusy(false);
            }
        }
    };

    const handleScan = async (codes: IDetectedBarcode[]) => {
        if (processing.current) return;
        const current = session.current;
        for (const detection of codes) {
            if (current !== session.current) return;
            const raw = detection.rawValue?.trim();
            if (!raw || seen.current.has(raw)) continue;
            // The scanner repeats frames. Keep retries explicit so one failed
            // request cannot flood the server while its code stays in view.
            seen.current.add(raw);
            signalQrDetected();
            const payload = parsePayload(raw);
            if (!payload) {
                setScanStatus('This code is not a Vizzy enrolment code.');
                pushEvent('Skipped an unrecognised code', false);
                continue;
            }
            await enrol(payload);
        }
    };

    return (
        <Dialog open onOpenChange={onOpenChange}>
            <DialogContent size="md">
                <DialogHeader>
                    <DialogTitle>Enrol devices on {wallName}</DialogTitle>
                </DialogHeader>
                <DialogBody>
                    <DialogDescription>
                        Point the camera at the code on each screen, controller or Gallery tablet.
                        Scanning stays on until you choose Done.
                    </DialogDescription>
                    <div className="overflow-hidden rounded-box border border-line bg-stage text-on-stage-2">
                        {camera === 'ready' ? (
                            <Suspense
                                fallback={
                                    <div className="flex h-80 w-full items-center justify-center">
                                        Starting the scanner…
                                    </div>
                                }
                            >
                                <Scanner
                                    allowMultiple
                                    onScan={(codes) => void handleScan(codes)}
                                    onError={(error) => cameraError(error.kind)}
                                    constraints={{ facingMode: { ideal: 'environment' } }}
                                    formats={['qr_code']}
                                    sound={false}

                                    scanDelay={250}
                                    classNames={{
                                        container: 'h-80 w-full',
                                        video: 'h-80 w-full object-cover'
                                    }}
                                />
                            </Suspense>
                        ) : (
                            <div className="flex h-80 w-full flex-col items-center justify-center gap-2">
                                <CameraIcon className="size-7" aria-hidden />
                                The camera is off.
                            </div>
                        )}
                    </div>
                    <output className="text-text-2">{scanStatus}</output>
                    <div className="flex items-center justify-between rounded-ctl border border-line px-3 py-2">
                        <span className="flex items-center gap-2">
                            <span
                                aria-hidden
                                className={cn(
                                    'size-2 rounded-full',
                                    qrDetectedFlash ? 'bg-accent' : 'bg-line-3'
                                )}
                            />
                            <span className={qrDetectedFlash ? 'font-medium' : 'text-text-2'}>
                                {qrDetectedFlash ? 'Code found' : 'Waiting for a code'}
                            </span>
                        </span>
                        <span className="text-text-2">Found: {qrDetections}</span>
                    </div>
                    <ul className="max-h-40 overflow-auto rounded-ctl border border-line p-2">
                        {scanEvents.length === 0 ? (
                            <li className="text-text-2">Nothing scanned yet.</li>
                        ) : (
                            scanEvents.map((event) => (
                                <li
                                    key={event.id}
                                    className={event.ok ? 'text-text' : 'font-medium text-err'}
                                >
                                    {event.text}
                                    {event.retry && (
                                        <Button
                                            variant="outline"
                                            disabled={busy}
                                            onClick={() => event.retry && void enrol(event.retry)}
                                        >
                                            Retry {shortId(event.retry.id)}
                                        </Button>
                                    )}
                                </li>
                            ))
                        )}
                    </ul>
                </DialogBody>
                <DialogFooter>
                    {camera === 'ask' || camera === 'retry' ? (
                        <Button variant="outline" onClick={startCamera}>
                            {camera === 'ask' ? 'Turn on camera' : 'Try the camera again'}
                        </Button>
                    ) : null}
                    <Button onClick={() => onOpenChange(false)}>Done</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
