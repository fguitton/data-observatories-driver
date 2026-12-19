import { cn } from '@repo/ui/lib/utils';

/**
 * Where one screen meets the next on a display, as faint lines over a slide (prototype
 * `VK.seams`), so a wide display reads as its screens rather than as one long bar.
 */
export function ScreenSeams({
    columns,
    rows,
    className
}: {
    columns: number;
    rows: number;
    className?: string;
}) {
    if (columns * rows <= 1) return null;
    const line = 'color-mix(in srgb, white 14%, transparent)';
    return (
        <span
            aria-hidden
            data-seams={`${columns} × ${rows}`}
            className={cn('pointer-events-none absolute inset-0', className)}
            style={{
                backgroundImage: `linear-gradient(to right, ${line} 1px, transparent 1px), linear-gradient(to bottom, ${line} 1px, transparent 1px)`,
                backgroundSize: `${100 / columns}% ${100 / rows}%`,
                backgroundPosition: '-1px -1px'
            }}
        />
    );
}
