import { useQueryClient } from '@tanstack/react-query';
import { useEffect } from 'react';
import { toast } from 'sonner';

import { BusClient } from './busClient';
import { workspace } from './workspaceClient';

export type ProjectUpdate = {
    kind: 'version_saved' | 'branch_changed' | 'archived' | 'merge_state' | 'merged' | 'published';
    branch: string;
};
/** Invalidate summaries, never replace editor data, files or unsubmitted conflict choices. */
export function projectKeys(project: string, update?: ProjectUpdate) {
    const review = ['merge-review', project + ':' + (update?.branch ?? '')];
    if (update?.kind === 'merge_state') return [review];
    const keys = [
        ['workspace-branches', project],
        ['workspace-divergence', project],
        ['workspace-history', project],
        ['projects', project, 'stages'],
        ['projects', project, 'audit']
    ];
    if (!update || update.kind === 'published')
        keys.push(['publications', project], ['projects', project]);
    if (update?.kind === 'merged' || update?.kind === 'archived') keys.push(review);
    return keys;
}

export function useProjectUpdates(
    project: string,
    branch: string,
    editor: boolean,
    editing: boolean
) {
    const client = useQueryClient();
    useEffect(() => {
        if (!editor) return;
        const refresh = (update?: ProjectUpdate) => {
            for (const queryKey of projectKeys(project, update)) {
                void client.invalidateQueries({
                    queryKey,
                    exact: queryKey[0] === 'projects' && queryKey.length === 2
                });
            }
        };
        const seen = new Set<string>();
        let reset: number | undefined;
        const receive = (event: Event) => {
            const { project: id, update } = (
                event as CustomEvent<{ project: string; update: ProjectUpdate }>
            ).detail;
            if (id !== project) return;
            const key = update.kind + ':' + update.branch;
            // Split has two authorised editor connections. Coalesce duplicate notifications.
            if (seen.has(key)) return;
            seen.add(key);
            reset ??= window.setTimeout(() => {
                reset = undefined;
                seen.clear();
            }, 0);
            refresh(update);
            if (
                editing &&
                branch &&
                branch === update.branch &&
                (update.kind === 'archived' || update.kind === 'merged')
            ) {
                toast.warning(
                    (update.kind === 'merged' ? 'Merged into main. ' : '') +
                        'This experiment is archived. Keep any unsaved edits and switch branches in Versions.',
                    { id: 'experiment-archived-' + branch, duration: 12000 }
                );
            }
        };
        const visit = () => {
            if (branch || editing)
                void workspace(
                    branch ? project + ':' + branch : project,
                    editing ? 'visit?editing=1' : 'visit',
                    'POST',
                    {}
                ).catch(() => {});
        };
        visit();
        const visiting =
            branch || editing ? window.setInterval(visit, editing ? 30000 : 5 * 60_000) : undefined;
        const focus = () => refresh();
        window.addEventListener('vizzy:project', receive);
        window.addEventListener('focus', focus);
        // Slides and Source already have an editor connection. Other Studio pages listen without joining a canvas or advertising a cursor.
        const bus = editing ? null : new BusClient({ auth: { kind: 'editor' } });
        const subscribe = () => {
            if (bus?.ready)
                bus.sendRaw(
                    JSON.stringify({ type: 'studio', source: project, path: '', watch: true })
                );
        };
        let connected = false;
        bus?.onReady(() => {
            subscribe();
            if (connected) refresh();
            connected = true;
        });
        const pulse = bus ? window.setInterval(subscribe, 4000) : undefined;
        return () => {
            window.removeEventListener('vizzy:project', receive);
            window.removeEventListener('focus', focus);
            window.clearInterval(pulse);
            window.clearInterval(visiting);
            window.clearTimeout(reset);
            bus?.destroy();
        };
    }, [project, branch, editor, editing, client]);
}
