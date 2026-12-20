import { Button } from '@repo/ui/components/button';
import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { ErrorNotice } from '@repo/ui/components/feedback';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useState } from 'react';
import { toast } from 'sonner';

import { workspace } from '~/lib/workspaceClient';
import type { earlierReleases } from '~/server/workspace/relaunch';

type Earlier = Awaited<ReturnType<typeof earlierReleases>>[number];

const release = (number: number | null, otherwise: string) =>
    number ? 'Release ' + number : otherwise;

/**
 * Displays still presenting an earlier release of this format. Each keeps it until its session
 * ends; someone who may publish can switch it now, which asks the room first (GAL-60, GAL-47).
 * No presenter is named (decision 37).
 */
export function RelaunchNow({
    projectId,
    stageId,
    mayPublish
}: {
    projectId: string;
    stageId: string;
    mayPublish: boolean;
}) {
    const queryClient = useQueryClient();
    const key = ['relaunch', projectId];
    const { data } = useQuery({
        queryKey: key,
        queryFn: () => workspace<Earlier[]>(projectId, 'relaunch'),
        retry: false
    });
    const [asking, setAsking] = useState<Earlier>();
    const relaunch = useMutation({
        mutationFn: (wall: Earlier) =>
            workspace(projectId, 'relaunch', 'POST', {
                wall: wall.wallId,
                revision: wall.revision,
                commit: wall.commit
            }),
        onSuccess: (_, wall) => {
            toast.success(`${wall.name} switched to ${release(wall.to, 'the new release')}.`);
            setAsking(undefined);
        },
        onSettled: () => void queryClient.invalidateQueries({ queryKey: key })
    });
    const walls = (data ?? []).filter((wall) => wall.stage === stageId);
    if (!walls.length) return null;
    return (
        <section aria-label="Displays on an earlier release" className="flex flex-col gap-2">
            <h3 className="font-medium">Displays on an earlier release</h3>
            <ul className="flex flex-col gap-2">
                {walls.map((wall) => (
                    <li
                        key={wall.wallId}
                        className="flex items-start justify-between gap-3 rounded-ctl border border-line px-3 py-2"
                    >
                        <span className="min-w-0">
                            <span className="block font-medium">{wall.name}</span>
                            <span className="block text-text-2">
                                Presenting {release(wall.from, 'an earlier release')} to a session,
                                which keeps it until it ends.
                            </span>
                        </span>
                        {mayPublish && (
                            <Button
                                variant="outline"
                                size="sm"
                                className="shrink-0"
                                onClick={() => {
                                    relaunch.reset();
                                    setAsking(wall);
                                }}
                            >
                                Switch now…
                            </Button>
                        )}
                    </li>
                ))}
            </ul>
            {asking ? (
                <ConfirmDialog
                    open
                    onOpenChange={(open) => !open && !relaunch.isPending && setAsking(undefined)}
                    title="Interrupt the session?"
                    description={`Someone is presenting ${release(asking.from, 'an earlier release')} on ${asking.name}, at slide ${asking.slide} of ${asking.slides}. Switching restarts it on ${release(asking.to, 'the new release')} at slide 1, as a new session. If the room’s Gallery is there, it is asked first. Otherwise it keeps ${release(asking.from, 'its release')} until the session ends.`}
                    confirmLabel="Switch now"
                    pendingLabel="Asking the room…"
                    pending={relaunch.isPending}
                    danger
                    onConfirm={() => relaunch.mutate(asking)}
                >
                    {/* A refusal, such as the room keeping the display, is said where it was asked. */}
                    {relaunch.error ? <ErrorNotice title={relaunch.error.message} /> : null}
                </ConfirmDialog>
            ) : null}
        </section>
    );
}
