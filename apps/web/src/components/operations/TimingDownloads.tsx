import { Button } from '@repo/ui/components/button';
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';

import { timingExport } from '~/lib/timingExport';
import { $savedTiming, $timingDownload } from '~/server/admin.fns';

export function TimingDownloads({ wallId, until }: { wallId: string; until: number }) {
    const [choice, select] = useState('');
    const [busy, setBusy] = useState(false);
    const runs = useQuery({
        queryKey: ['timing-recordings', wallId, until],
        queryFn: () => $savedTiming({ data: { wallId } }),
        gcTime: 0,
        refetchInterval: (q) => (q.state.data?.some((s) => !s.ready) ? 5000 : 60000)
    });
    if (runs.isError)
        return (
            <p role="alert">
                Couldn’t load saved timing sessions.{' '}
                <button className="underline" onClick={() => void runs.refetch()}>
                    Retry
                </button>
            </p>
        );
    if (!runs.data?.length) return null;
    const run = runs.data.find((r) => r.id === choice) ?? runs.data[0];
    async function download() {
        setBusy(true);
        try {
            const report = await timingExport((after) =>
                $timingDownload({ data: { wallId, id: run.id, after } })
            );
            const stamp = new Date(report.started).toISOString().replaceAll(':', '-').slice(0, 19);
            const url = URL.createObjectURL(
                new Blob([JSON.stringify(report)], { type: 'application/json' })
            );
            const link = document.createElement('a');
            link.href = url;
            link.download =
                'vizzy-timing-' + wallId.replace(/[^a-zA-Z0-9_-]/g, '-') + '-' + stamp + 'Z.json';
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 30000);
            if (!report.samples.length) toast.warning('No screen readings reached this session.');
            else
                toast.success(
                    report.sampleCount +
                        ' readings from ' +
                        report.reportingPositions +
                        ' screen positions'
                );
        } catch (e) {
            toast.error(
                e instanceof Error ? e.message : 'Couldn’t download this session. Try again.'
            );
        } finally {
            setBusy(false);
        }
    }
    return (
        <div className="flex flex-col items-start gap-2 border-t border-line pt-3 text-sm">
            <label className="flex max-w-full flex-col gap-1">
                Saved timing sessions
                <select
                    className="rounded-md border border-line bg-field px-2 py-1"
                    disabled={busy}
                    value={run.id}
                    onChange={(e) => select(e.target.value)}
                >
                    {runs.data.map((r) => (
                        <option key={r.id} value={r.id}>
                            {new Date(r.started).toLocaleString()} ·{' '}
                            {Math.round((r.ended - r.started) / 1000)} s
                        </option>
                    ))}
                </select>
            </label>
            {run.lost > 0 ? <p role="alert">{run.lost} readings could not be saved.</p> : null}
            <div className="flex flex-wrap items-center gap-3">
                <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || !run.ready}
                    onClick={() => void download()}
                >
                    {busy ? 'Preparing file…' : 'Download timing JSON'}
                </Button>
                <span className="text-text-2">
                    {run.ready
                        ? 'Available until ' + new Date(run.expires).toLocaleString()
                        : 'Available a few seconds after collection ends.'}
                </span>
            </div>
        </div>
    );
}
