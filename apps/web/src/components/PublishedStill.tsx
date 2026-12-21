import { useEffect, useRef, useState } from 'react';

import { signedFetch } from '~/lib/signedFetch';

/** Keep the existing poster or slide label until a permitted capture has loaded. */
export function PublishedStill({
    project,
    commit,
    slide,
    wall,
    full = false,
    className
}: {
    project: string;
    commit: string;
    slide: string;
    wall?: string;
    full?: boolean;
    className: string;
}) {
    const ref = useRef<HTMLSpanElement>(null);
    const [result, setResult] = useState<{ url: string; label: string; key: string }>();
    const key = new URLSearchParams({ project, commit, slide, full: full ? '1' : '0' }).toString();
    useEffect(() => {
        const abort = new AbortController();
        let url: string | undefined,
            timer: ReturnType<typeof setTimeout> | undefined,
            tries = 0;
        async function read() {
            try {
                const res = await signedFetch(
                    '/api/still?' + key,
                    { signal: abort.signal },
                    wall ? { deviceKind: 'controller', wallId: wall } : undefined
                );
                if (abort.signal.aborted || !res.ok) return;
                if (res.status === 204) {
                    if (++tries < 6) timer = setTimeout(read, 5000 * tries);
                    return;
                }
                if (res.headers.get('content-type') !== 'image/webp') return;
                const blob = await res.blob();
                if (abort.signal.aborted) return;
                url = URL.createObjectURL(blob);
                const time = Number(res.headers.get('X-Vizzy-Data-Time'));
                const source = res.headers.get('X-Vizzy-Data-Source');
                const label =
                    source === 'sample'
                        ? 'Sample data'
                        : source === 'simulation'
                          ? 'Simulated'
                          : 'Wall view';
                setResult({
                    url,
                    key,
                    label: label + (time ? ' · Data from ' + new Date(time).toLocaleString() : '')
                });
            } catch {
                /* Keep the existing fallback. */
            }
        }
        const observer = new IntersectionObserver((entries) => {
            if (entries.some((e) => e.isIntersecting)) {
                observer.disconnect();
                void read();
            }
        });
        observer.observe(ref.current!);
        return () => {
            observer.disconnect();
            abort.abort();
            clearTimeout(timer);
            if (url) URL.revokeObjectURL(url);
        };
    }, [key, wall]);
    return (
        <span
            ref={ref}
            className={result?.key === key ? className : 'size-px shrink-0'}
            aria-hidden
        >
            {result?.key === key ? (
                <img
                    className="h-full w-full bg-black object-contain"
                    src={result.url}
                    alt=""
                    title={result.label}
                />
            ) : null}
        </span>
    );
}
