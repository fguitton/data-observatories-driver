import { Logo } from '@repo/ui/components/logo';
import { cn } from '@repo/ui/lib/utils';
import type { ReactNode } from 'react';

/**
 * A full-screen notice that Vizzy draws on a wall screen or inside a web layer when it cannot show
 * the slide, with the Vizzy Studio logo quietly at the foot (decision 79).
 */
export function WallNotice({ children, className }: { children: ReactNode; className?: string }) {
    return (
        <div
            className={cn(
                // `dark` keeps the QR code in the muted dark-theme ink on this dark grey.
                'dark relative flex h-screen w-screen cursor-none flex-col items-center justify-center gap-4 overflow-hidden bg-neutral-900 text-neutral-400',
                className
            )}
        >
            {children}
            <Logo
                label={null}
                className="absolute bottom-[5.2vmin] left-1/2 h-[4.1vmin] -translate-x-1/2 text-on-stage opacity-70"
            />
        </div>
    );
}
