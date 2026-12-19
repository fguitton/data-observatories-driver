import { Skeleton, SkeletonLines, SkeletonRows } from '@repo/ui/components/skeleton';

/**
 * The Processing page while its first report loads, in the page's own shape: the five status
 * tiles, the coverage and workers panels and the job table, so nothing moves when it arrives.
 */
export function ProcessingSkeleton() {
    return (
        <div aria-busy className="flex flex-col gap-6">
            <span className="sr-only">Loading processing jobs and workers</span>
            <div
                data-part="tiles"
                className="grid grid-cols-2 overflow-hidden rounded-box border border-line sm:grid-cols-5 sm:divide-x sm:divide-line"
            >
                {Array.from({ length: 5 }, (_, i) => (
                    <div key={i} data-part="tile" className="flex flex-col gap-2 p-4">
                        <Skeleton className="h-3 w-16" />
                        <Skeleton className="h-6 w-10" />
                    </div>
                ))}
            </div>
            <div className="grid gap-4 md:grid-cols-2">
                {['coverage', 'workers'].map((panel) => (
                    <section
                        key={panel}
                        data-part="panel"
                        className="flex h-44 flex-col gap-3 rounded-box border border-line p-4"
                    >
                        <Skeleton className="h-4 w-32" />
                        <SkeletonLines lines={3} />
                    </section>
                ))}
            </div>
            <div className="flex items-center gap-3">
                <Skeleton className="mr-auto h-4 w-24" />
                <Skeleton className="h-9 w-40" />
            </div>
            <SkeletonRows rows={6} />
        </div>
    );
}
