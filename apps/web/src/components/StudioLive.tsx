import { PresentationIcon } from '@phosphor-icons/react';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useEffectEvent, useMemo, useState, useSyncExternalStore } from 'react';

import { NewTabAnchor } from '~/components/NewTabLink';
import { getDeterministicCursorColor } from '~/lib/cursorColor';
import { StudioLink, type Collaborator, type Session } from '~/lib/studioLink';
import { workspace } from '~/lib/workspaceClient';

import { WallBindingBar } from './WallBindingBar';

export function useDraft(source: string, version?: number) {
    const [result, setResult] = useState<{
        hash?: string;
        version: number;
        error?: string;
        source: string;
    }>();
    const [retry, setRetry] = useState(0);
    useEffect(() => {
        if (!version) return;
        let cancelled = false;
        const timer = setTimeout(() => {
            void workspace<{ version: number; hash?: string; error?: string }>(
                source,
                'draft-build',
                'POST',
                { version }
            )
                .then((next) => {
                    if (!cancelled) setResult({ ...next, source });
                })
                .catch((e) => {
                    if (!cancelled)
                        setResult((old) => ({
                            source,
                            version,
                            hash: old?.source === source ? old.hash : undefined,
                            error: e.message
                        }));
                });
        }, 110);
        return () => {
            cancelled = true;
            clearTimeout(timer);
        };
    }, [source, version, retry]);
    const current = result?.source === source ? result : undefined;
    return {
        hash: current?.hash,
        updating: current?.version !== version,
        error: current?.version === version ? current?.error : undefined,
        retry: () => setRetry((n) => n + 1)
    };
}
const offline: { link?: StudioLink; people: Collaborator[] } = { people: [] };

function studioConnection(id: string) {
    let snapshot = offline;
    return {
        getSnapshot: () => snapshot,
        subscribe: (notify: () => void) => {
            const link = new StudioLink(id);
            snapshot = { link, people: [] };
            link.onPeers = (people) => {
                snapshot = { link, people };
                notify();
            };
            notify();
            return () => {
                link.onPeers = undefined;
                link.destroy();
                snapshot = offline;
            };
        },
        watchChanges: (refresh: () => void) => {
            const link = snapshot.link;
            if (!link) return;
            link.onChange = refresh;
            window.addEventListener('focus', refresh);
            return () => {
                window.removeEventListener('focus', refresh);
                link.onChange = undefined;
            };
        }
    };
}

export function useStudioLink(id: string, refresh: () => void) {
    const connection = useMemo(() => studioConnection(id), [id]);
    const { link, people } = useSyncExternalStore(
        connection.subscribe,
        connection.getSnapshot,
        () => offline
    );
    const onRefresh = useEffectEvent(refresh);
    useEffect(() => connection.watchChanges(() => onRefresh()), [connection]);
    return { link, people };
}
export function People({ list }: { list: Collaborator[] }) {
    return (
        <>
            {list.map((p) => (
                <span
                    key={p.peer}
                    title={p.user + ' · ' + p.path}
                    className="inline-flex max-w-24 items-center gap-1 text-xs"
                >
                    <span
                        className="size-2 shrink-0 rounded-full"
                        style={{ background: getDeterministicCursorColor(p.user) }}
                    />
                    <span className="truncate">{p.name}</span>
                </span>
            ))}
        </>
    );
}
/**
 * The presentations and slides that run this project's code, and the one live edits go to: the
 * one the user chose, else one on a wall, else one that uses the open entry.
 */
export function useLiveSessions(
    link: StudioLink | undefined,
    entry: string | undefined,
    onSelect: (session: Session | undefined, at: number) => void,
    origin?: { returnFormat?: string; returnSlide?: string }
) {
    const id = link?.source ?? '';
    const [selected, setSelected] = useState('');
    const { data = [], refetch } = useQuery({
        queryKey: ['studio-sessions', id],
        queryFn: () => workspace<Session[]>(id, 'sessions'),
        refetchInterval: 5000,
        enabled: !!link
    });
    const active = link
        ? (data.find((s) => sessionKey(s) === selected) ??
          data.find((s) => s.format === origin?.returnFormat && s.slide === origin?.returnSlide) ??
          data.find(
              (s) => s.format === origin?.returnFormat && entry && s.entries.includes(entry)
          ) ??
          data.find((s) => origin?.returnFormat && s.format === origin.returnFormat) ??
          data.find((s) => s.walls.length) ??
          data.find((s) => entry && s.entries.includes(entry)) ??
          data[0])
        : undefined;
    useEffect(() => {
        if (!link) return;
        return link.watchSessions(() => {
            void refetch();
        });
    }, [link, refetch]);
    useEffect(() => {
        if (!link) return;
        link.select(active);
        onSelect(active, Date.now());
    }, [link, active, onSelect]);
    return { sessions: link ? data : [], active, choose: setSelected };
}

const sessionKey = (s: Session) => s.commit + '/' + s.slide;

/**
 * Which presentation and slide receive live edits, with a way to open it (preview panel header).
 */
export function LiveSessionPicker({
    project,
    sessions,
    active,
    onChoose,
    entry
}: {
    project: string;
    sessions: Session[];
    active?: Session;
    entry?: string;
    onChoose: (key: string) => void;
}) {
    if (!active) return null;
    return (
        <span className="flex min-w-0 items-center gap-1">
            <select
                className="max-w-44 min-w-0 truncate rounded-ctl border border-line bg-field px-1 py-0.5"
                aria-label="Which slide the display shows while you edit"
                title="Which slide the display shows while you edit"
                value={sessionKey(active)}
                onChange={(e) => onChoose(e.target.value)}
            >
                {sessions.map((s) => (
                    <option key={sessionKey(s)} value={sessionKey(s)}>
                        {s.stage} / {s.name}
                        {entry && s.entries.includes(entry) ? ' · Used here' : ''}
                        {s.walls.length ? ' · Live' : ''}
                    </option>
                ))}
            </select>
            <NewTabAnchor
                className="shrink-0 rounded-ctl p-1 text-text-2 hover:bg-hover hover:text-text"
                href={'/quarry/editor/' + project + '/' + sessionKey(active)}
                title="Open this slide in the editor in a new tab"
                aria-label="Open this slide in the editor in a new tab"
            >
                <PresentationIcon className="size-4" aria-hidden />
            </NewTabAnchor>
        </span>
    );
}

/** The Studio bar's part of live editing: the LIVE state, wall progress and *Show on wall*. */
export function StudioLive({ link, active }: { link: StudioLink; active?: Session }) {
    const [progress, setProgress] = useState<
        Record<string, { at: number; ready: number; total: number; done: boolean }>
    >({});
    const [targetWall, setTargetWall] = useState('');
    useEffect(() => {
        const timers = new Map<string, ReturnType<typeof setTimeout>>();
        const unwatch = link.watchProgress((p) => {
            clearTimeout(timers.get(p.wall));
            if (!p.done)
                timers.set(
                    p.wall,
                    setTimeout(
                        () =>
                            setProgress((old) =>
                                old[p.wall]?.at === p.at
                                    ? { ...old, [p.wall]: { ...p, done: true } }
                                    : old
                            ),
                        5000
                    )
                );
            setProgress((old) => ((old[p.wall]?.at ?? 0) > p.at ? old : { ...old, [p.wall]: p }));
        });
        return () => {
            timers.forEach((timer) => clearTimeout(timer));
            unwatch();
        };
    }, [link]);
    if (!active) return null;
    const project = link.source.split(':')[0];
    const wall = active.walls.includes(targetWall) ? targetWall : active.walls[0];
    const preparing = wall && progress[wall] && !progress[wall].done ? progress[wall] : undefined;
    return (
        <>
            {active.walls.length > 1 ? (
                <select
                    className="max-w-44 min-w-0 shrink truncate rounded-ctl border border-line bg-field p-1.5 text-signal"
                    aria-label="Display to stop showing on"
                    value={wall}
                    onChange={(e) => setTargetWall(e.target.value)}
                >
                    {active.walls.map((id) => (
                        <option value={id} key={id}>
                            Live · {id}
                        </option>
                    ))}
                </select>
            ) : (
                wall && (
                    <strong
                        className="min-w-0 shrink truncate text-signal"
                        title={'Live · ' + wall}
                    >
                        Live · {wall}
                    </strong>
                )
            )}
            {preparing && (
                <output
                    className="min-w-0 shrink truncate text-text-2"
                    title={
                        'Getting the display ready · ' +
                        preparing.ready +
                        ' of ' +
                        preparing.total +
                        ' ready'
                    }
                >
                    Getting the display ready · {preparing.ready} of {preparing.total} ready
                </output>
            )}
            <WallBindingBar
                key={sessionKey(active)}
                engine={link}
                target={{
                    layout: active.layout,
                    projectId: project,
                    commitId: active.commit,
                    activeSlideId: active.slide
                }}
                boundWallId={wall ?? null}
            />
        </>
    );
}
