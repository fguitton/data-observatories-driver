import { EyeIcon } from '@phosphor-icons/react';
import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { useMutation } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { toast } from 'sonner';

import { $adminIdentifyScreens } from '~/server/admin.fns';

import { identifyText, screenNumber, type Position } from './screens';

type Wall = {
    wallId: string;
    boundProjectId?: string | null;
    layoutTemplate?: { columns: number; rows: number } | null;
};

/**
 * Identify for a display page: each screen, or one, shows its number and position for 30 s.
 * While the display shows something the room would see it, so that asks first.
 */
export function useIdentify(wall: Wall, wallName: string) {
    const [asking, setAsking] = useState<{ node?: Position } | null>(null);
    const [shown, setShown] = useState<{
        until: number;
        target: number | null;
        silent: number[];
    } | null>(null);
    useEffect(() => {
        if (!shown) return;
        const timer = setTimeout(() => setShown(null), shown.until - Date.now());
        return () => clearTimeout(timer);
    }, [shown]);
    const layout = wall.layoutTemplate;
    const run = useMutation({
        mutationFn: ({ node, stop = false }: { node?: Position; stop?: boolean }) =>
            $adminIdentifyScreens({ data: { wallId: wall.wallId, node, stop } }),
        onSuccess: ({ until, silent }, { node }) => {
            setAsking(null);
            setShown(
                until && layout
                    ? {
                          until,
                          silent,
                          target: node ? screenNumber(node, layout.columns) : null
                      }
                    : null
            );
        },
        onError: (e: Error) => toast.error(e.message || 'Couldn’t show the numbers. Try again.')
    });
    const start = (node?: Position) =>
        wall.boundProjectId ? setAsking({ node }) : run.mutate({ node });
    const target = asking?.node && layout ? screenNumber(asking.node, layout.columns) : null;
    const notice = shown ? (
        <output className="flex items-center gap-2 rounded-box border border-line px-3 py-2">
            <EyeIcon aria-hidden className="size-4 shrink-0" />
            <span className="flex-1">
                {identifyText(
                    wallName,
                    shown.target,
                    shown.silent,
                    layout ? layout.columns * layout.rows : 0
                )}
            </span>
            <Button
                variant="outline"
                size="sm"
                disabled={run.isPending}
                onClick={() => run.mutate({ stop: true })}
            >
                Stop
            </Button>
        </output>
    ) : null;
    const dialog = (
        <ConfirmDialog
            open={!!asking}
            onOpenChange={(open) => !open && setAsking(null)}
            title={target ? `Show screen ${target}’s number?` : `Show the screen numbers?`}
            description={`${wallName} is showing something now, so the room sees ${target ? 'the number' : 'each screen’s number'} over it for 30 s.`}
            confirmLabel={target ? 'Identify' : 'Identify screens'}
            pending={run.isPending}
            onConfirm={() => asking && run.mutate({ node: asking.node })}
        />
    );
    return {
        start,
        stop: () => run.mutate({ stop: true }),
        active: !!shown,
        pending: run.isPending,
        available: !!layout,
        notice,
        dialog
    };
}
