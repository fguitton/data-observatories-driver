import { ConfirmDialog } from '@repo/ui/components/confirm-dialog';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';

import { $adminStopPresentation, $adminWallPresenter } from '~/server/admin.fns';

import type { Presenter, StopPath } from '../server/presentationStop';

/** Who presents what, in words: the person from Studio, or the room's Gallery. */
export function presenterLine(presenter: Presenter) {
    const project = presenter.projectName ?? 'a project';
    const who =
        presenter.source === 'gallery'
            ? 'The Gallery'
            : (presenter.presenterName ?? presenter.presenterEmail ?? 'Someone in Studio');
    return `${who} is presenting ${project} on ${presenter.wallName}.`;
}

/** What the display shows once the presentation ends: the loop scheduled now, or nothing. */
export function stopConsequence(presenter: Presenter, via: StopPath) {
    if (presenter.loopResumes)
        return `The ${presenter.loopResumes} loop is scheduled now and plays on it straight away. The project is not changed.`;
    return via === 'wall'
        ? 'The display goes dark until someone shows something on it again. The project is not changed.'
        : 'You can then show your project on it.';
}

/** The toast once it has stopped. */
export function stoppedMessage(stopped: Presenter, via: StopPath) {
    if (stopped.loopResumes)
        return `The ${stopped.loopResumes} loop plays on ${stopped.wallName} again`;
    return via === 'wall'
        ? `${stopped.wallName} shows nothing now`
        : `The presentation on ${stopped.wallName} has stopped`;
}

/**
 * Ending a presentation without the room (decision 102): it names the wall and who is presenting,
 * says the room won't be asked, and ends exactly what it named. From a wall's page operators and
 * administrators clear the wall; from Studio an administrator stops it to show their own project.
 */
export function StopPresentationDialog({
    wallId,
    wallName,
    via,
    open,
    onOpenChange,
    onStopped
}: {
    wallId: string;
    wallName: string;
    via: StopPath;
    open: boolean;
    onOpenChange: (open: boolean) => void;
    onStopped?: (presenter: Presenter) => void;
}) {
    const queryClient = useQueryClient();
    const { data: presenter, isPending } = useQuery({
        queryKey: ['walls', 'presenter', wallId],
        queryFn: () => $adminWallPresenter({ data: { wallId } }),
        enabled: open,
        staleTime: 0
    });
    const stop = useMutation({
        mutationFn: (shown: Presenter) =>
            $adminStopPresentation({ data: { wallId, revision: shown.revision, via } }),
        onSuccess: (stopped) => {
            void queryClient.invalidateQueries({ queryKey: ['walls'] });
            void queryClient.invalidateQueries({ queryKey: ['admin'] });
            toast.success(stoppedMessage(stopped, via));
            onOpenChange(false);
            onStopped?.(stopped);
        },
        onError: (e: Error) => {
            void queryClient.invalidateQueries({ queryKey: ['walls', 'presenter', wallId] });
            toast.error(e.message || 'Could not stop the presentation');
        }
    });
    return (
        <ConfirmDialog
            open={open}
            onOpenChange={onOpenChange}
            danger
            title={via === 'wall' ? `Clear what ${wallName} shows?` : 'Stop the presentation?'}
            description={
                isPending
                    ? `Checking what ${wallName} shows…`
                    : presenter
                      ? `${presenterLine(presenter)} The room won’t be asked: it ends now. ${stopConsequence(presenter, via)}`
                      : `${wallName} is not presenting anything you can stop here.`
            }
            confirmLabel={via === 'wall' ? 'Clear display' : 'Stop the presentation'}
            pendingLabel="Stopping…"
            pending={stop.isPending}
            unavailable={!presenter}
            onConfirm={() => presenter && stop.mutate(presenter)}
        />
    );
}
