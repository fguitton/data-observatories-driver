import { Button } from '@repo/ui/components/button';
import {
    Popover,
    PopoverTrigger,
    PopoverContent,
    PopoverHeader,
    PopoverTitle,
    PopoverDescription
} from '@repo/ui/components/popover';
import { useQuery } from '@tanstack/react-query';
import { useState, useEffect } from 'react';

import { workspace } from '~/lib/workspaceClient';
type Status = {
    canControl: boolean;
    canManageInputs: boolean;
    automatic?: boolean;
    generation?: string;
    mode: 'off' | 'last-known' | 'sandbox';
    error?: string;
    dataTimes?: { name: string; updated: number; stale: boolean }[];
    delegated?: string[];
    active?: string;
    requested?: string;
    rejected?: string;
    updated?: string;
};
export function usePreviewRuntime(id: string, enabled: boolean) {
    const { data, refetch, isError } = useQuery({
        queryKey: ['preview-runtime', id],
        queryFn: () => workspace<Status>(id, 'preview-runtime'),
        enabled,
        refetchInterval: (q) => (q.state.data?.generation ? 2500 : 12000)
    });
    const [mine, own] = useState('');
    useEffect(() => {
        if (!mine || mine !== data?.generation) return;
        const timer = setInterval(() => {
            void workspace(id, 'preview-runtime', 'POST', {
                action: 'renew',
                generation: mine
            }).catch(() => void refetch());
        }, 12000);
        return () => clearInterval(timer);
    }, [id, mine, data?.generation, refetch]);
    async function change(action: string) {
        await workspace(id, 'preview-runtime', 'POST', {
            action,
            generation: data?.generation
        });
        const next = await refetch();
        own(next.data?.generation ?? '');
    }
    return { data, failed: isError, refetch, change, mine: !!mine && data?.generation === mine };
}
export function PreviewRuntime({
    runtime,
    services,
    disabled
}: {
    runtime: ReturnType<typeof usePreviewRuntime>;
    disabled: boolean;
    services: string[];
}) {
    const { data, change, mine } = runtime;
    const [open, setOpen] = useState(false);
    const [mode, select] = useState('last-known');
    const [error, report] = useState('');
    const [busy, setBusy] = useState(false);
    async function run(action: string) {
        setBusy(true);
        report('');
        try {
            await change(action);
            if (action !== 'reset') setOpen(false);
        } catch (e) {
            report((e as Error).message);
        } finally {
            setBusy(false);
        }
    }
    const running = !!data?.generation;
    const choices = {
        'last-known': [
            'Last known data',
            'Run your draft with saved messages from approved sources. This opens no new connections.'
        ],
        sandbox: [
            'Live sources',
            'Run your draft with the live data sources approved for this project. Other editors can see the results.'
        ]
    };
    const options = (['last-known', 'sandbox'] as const).filter(
        (key) => key !== 'sandbox' || data?.canManageInputs
    );
    const selected = options.find((key) => key === mode) ?? 'last-known';
    const title = !running
        ? 'Test run'
        : data.error
          ? 'Test run failed'
          : data.active !== data.requested
            ? 'Starting test run…'
            : 'Test run on';
    return (
        <Popover
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (next) void runtime.refetch();
            }}
        >
            <PopoverTrigger className="cursor-pointer rounded border bg-bg px-2 py-1.5 text-xs">
                {title}
            </PopoverTrigger>
            <PopoverContent
                align="end"
                className="max-h-[min(80dvh,var(--available-height))] w-100 max-w-[92vw] overflow-y-auto break-words"
            >
                <PopoverHeader>
                    <PopoverTitle>{running ? title : 'Test your server code'}</PopoverTitle>
                    <PopoverDescription>
                        {running
                            ? 'Everyone previewing the same draft shares this test.'
                            : 'Run your draft server code so buttons and other interactions work in the preview. Everyone previewing the same draft shares the test.'}{' '}
                        Changes stay separate from the published presentation.
                    </PopoverDescription>
                </PopoverHeader>
                {!data ? (
                    <output className="block">
                        {runtime.failed
                            ? 'Couldn’t check the test run. Reopen this menu to try again.'
                            : 'Checking for a running test…'}
                    </output>
                ) : running ? (
                    <>
                        <p>
                            {data.automatic ? (
                                'The display showing your draft started this test by itself, using the last known data.'
                            ) : (
                                <>
                                    {data.mode === 'sandbox'
                                        ? 'Using approved live data sources.'
                                        : 'Using the last known data.'}{' '}
                                    {mine
                                        ? 'Keep this tab open to continue testing.'
                                        : 'Another tab is keeping this test running.'}
                                </>
                            )}{' '}
                            Each display showing your draft keeps its own test data.
                        </p>
                        <ul>
                            {data.dataTimes?.map((input) => (
                                <li key={input.name}>
                                    {input.name} ·{' '}
                                    {input.updated
                                        ? (input.stale ? 'Saved ' : 'Received ') +
                                          new Date(input.updated).toLocaleString()
                                        : 'No data yet'}
                                </li>
                            ))}
                        </ul>
                        {data.error && (
                            <p role="alert">
                                {data.error}{' '}
                                {data.active ? 'The last working version is still running.' : ''}
                            </p>
                        )}
                        {!!data.delegated?.length && (
                            <details>
                                <summary>Technical details</summary>Also running on other servers ·{' '}
                                {data.delegated.join(', ')}
                            </details>
                        )}
                        {data.canControl && (
                            <>
                                <p className="text-xs text-text-2">
                                    Reset clears test data for everyone. Stopping ends the shared
                                    test.{data.automatic && ' A live display can start it again.'}
                                </p>
                                <div className="flex flex-wrap gap-2">
                                    {(data.mode !== 'sandbox' || data.canManageInputs) && (
                                        <Button
                                            size="sm"
                                            variant="outline"
                                            disabled={busy}
                                            onClick={() => void run('reset')}
                                        >
                                            Reset test data
                                        </Button>
                                    )}
                                    <Button
                                        size="sm"
                                        variant="outline"
                                        disabled={busy}
                                        onClick={() => void run('stop')}
                                    >
                                        Stop test run
                                    </Button>
                                </div>
                            </>
                        )}
                    </>
                ) : (
                    data.canControl && (
                        <>
                            {options.length > 1 ? (
                                <fieldset className="space-y-2">
                                    <legend className="font-medium">Data</legend>
                                    {options.map((key) => (
                                        <label
                                            key={key}
                                            className="flex cursor-pointer items-start gap-2 rounded-lg border p-2.5 has-checked:border-primary-bg has-checked:bg-raised/50"
                                        >
                                            <input
                                                type="radio"
                                                className="mt-1"
                                                name="server-test-data"
                                                aria-label={choices[key][0]}
                                                checked={selected === key}
                                                onChange={() => {
                                                    select(key);
                                                    report('');
                                                }}
                                            />
                                            <span>
                                                <span className="block font-medium">
                                                    {choices[key][0]}
                                                </span>
                                                <span className="text-xs text-text-2">
                                                    {choices[key][1]}
                                                    {!!services.length &&
                                                        ' Services include ' +
                                                            services.join(', ') +
                                                            '.'}
                                                </span>
                                            </span>
                                        </label>
                                    ))}
                                </fieldset>
                            ) : (
                                <p>{choices['last-known'][1]}</p>
                            )}
                            {disabled && (
                                <output className="block">
                                    Save your changes and wait for a working preview before
                                    starting.
                                </output>
                            )}
                            <Button
                                size="sm"
                                disabled={disabled || busy}
                                onClick={() => void run(selected)}
                            >
                                {busy ? 'Starting…' : 'Start test run'}
                            </Button>
                        </>
                    )
                )}
                {data && !data.canControl && (
                    <p>
                        You are acting as someone else, so you cannot {running ? 'manage' : 'start'}{' '}
                        this test.
                    </p>
                )}
                {error && (
                    <p role="alert" className="text-err">
                        {error}
                    </p>
                )}
            </PopoverContent>
        </Popover>
    );
}
