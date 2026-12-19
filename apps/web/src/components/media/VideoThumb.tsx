import { ProjectImage } from '@repo/ui/components/project-image';
import { normalizeAssetSrc } from '@repo/ui/lib/assetVariants';
import { cn } from '@repo/ui/lib/utils';

/** A video's length as m:ss, or h:mm:ss from an hour. */
export function videoDuration(seconds: number) {
    const total = Math.max(0, Math.round(seconds));
    const h = Math.floor(total / 3600),
        m = Math.floor((total % 3600) / 60),
        s = total % 60;
    const ss = String(s).padStart(2, '0');
    return h ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`;
}

/**
 * A video's card in Media (S11): its prepared still, or its first frame when it has none, with
 * its length in a badge. Never an empty checkerboard.
 */
export function VideoThumb({
    url,
    previewUrl,
    blurhash,
    duration,
    className
}: {
    url: string;
    previewUrl?: string | null;
    blurhash?: string;
    duration?: number;
    className?: string;
}) {
    return (
        <div className={cn('relative size-full overflow-hidden bg-stage', className)}>
            {previewUrl ? (
                <ProjectImage
                    src={previewUrl}
                    blurhash={blurhash}
                    alt=""
                    className="size-full"
                    imgClassName="object-cover"
                    loading="lazy"
                    fetchPriority="low"
                />
            ) : (
                // The first frame, without playing: metadata and one frame only.
                <video
                    src={normalizeAssetSrc(url) + '#t=0.1'}
                    preload="metadata"
                    muted
                    playsInline
                    aria-hidden
                    tabIndex={-1}
                    className="pointer-events-none size-full object-cover"
                />
            )}
            {duration ? (
                <span className="absolute right-1 bottom-1 rounded-sm bg-scrim px-1 font-mono text-[10px] text-on-stage tabular-nums">
                    {videoDuration(duration)}
                </span>
            ) : null}
        </div>
    );
}
