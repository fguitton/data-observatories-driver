import type { RoomCause } from '@repo/db/documents';
export function roomNotice(cause: RoomCause | undefined, name?: string) {
    switch (cause) {
        case 'operator':
            return 'Ended by Operations.';
        case 'withdrawal':
            return 'This release was withdrawn.';
        case 'studio-live':
            return name && name !== 'Studio'
                ? `${name} took the display live from Studio.`
                : 'The display is live from Studio.';
        case 'preview':
            return 'Studio is previewing on this display.';
        case 'signage':
            return 'Signage resumed.';
        case 'expired':
            return 'The live session expired.';
        case 'restore':
            return 'Studio live ended.';
        case 'relaunch':
            return 'The new release is on display.';
        default:
            return 'Someone ended this presentation from another screen.';
    }
}
