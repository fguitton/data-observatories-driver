import { Button } from '@repo/ui/components/button';
import { useQuery, useSuspenseQuery } from '@tanstack/react-query';
import { useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';

import { librarySuggestions } from '~/lib/librarySuggestions';
import { isAssetProcessing } from '~/lib/mediaUtils';
import type { Settings } from '~/lib/workspace';
import { workspace, type Tree } from '~/lib/workspaceClient';
import { projectAssetsQueryOptions, projectQueryOptions } from '~/server/projects.queries';

import { useStudioFormat } from './StudioShell';

type Config = { version: number; value: Settings };
function CopyPath({ path }: { path: string }) {
    return (
        <button
            className="text-left font-mono text-xs break-all underline"
            type="button"
            title="Copy SDK reference"
            onClick={async () => {
                try {
                    await navigator.clipboard.writeText(
                        'await asset(' + JSON.stringify(path) + ')'
                    );
                    toast.success('SDK reference copied');
                } catch {
                    toast.error('Copy the path manually');
                }
            }}
        >
            {path}
        </button>
    );
}

function LocalPreview({ id }: { id: string }) {
    const { data: project } = useSuspenseQuery(projectQueryOptions(id.split(':')[0]));
    const format = useStudioFormat(project);
    const [share, setShare] = useState(false);
    const [url, setUrl] = useState('http://localhost:5173/');
    const [hash, setHash] = useState('');
    const [connected, setConnected] = useState(false);
    const [busy, setBusy] = useState(false);
    const disconnect = useRef<() => void>(() => {});
    const [preview, setPreview] = useState({ id, format });
    if (preview.id !== id || preview.format !== format) {
        setPreview({ id, format });
        setConnected(false);
        setHash('');
    }
    useEffect(() => () => disconnect.current(), [id, format]);
    function open() {
        const target = URL.parse(url);
        if (
            !target ||
            !['http:', 'https:'].includes(target.protocol) ||
            !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) ||
            target.username ||
            target.password
        ) {
            toast.error('Enter the local preview URL on localhost or loopback');
            return;
        }
        disconnect.current();
        setConnected(false);
        target.searchParams.set('vizzyStudio', location.origin);
        target.searchParams.delete('vizzySlides');
        if (share) {
            target.searchParams.set('vizzySlides', '1');
            target.searchParams.set('w', 'studio-' + crypto.randomUUID());
        }
        const child = window.open(target.href, '_blank');
        if (!child) {
            toast.error('Allow the local preview window to open');
            return;
        }
        let port: MessagePort | undefined;
        function ready(event: MessageEvent) {
            if (
                event.source !== child ||
                event.origin !== target?.origin ||
                event.data !== 'vizzy-library-ready'
            )
                return;
            port?.close();
            const channel = new MessageChannel();
            port = channel.port1;
            const reply = port;
            reply.onmessage = async ({ data }) => {
                if (
                    typeof data?.id !== 'string' ||
                    !['#assetTile', '#assetPart', '#assetInfo'].includes(data.name)
                )
                    return;
                try {
                    const result = await workspace(id, 'library-preview', 'POST', {
                        hash,
                        name: data.name,
                        input: data.input
                    });
                    reply.postMessage({ id: data.id, result });
                } catch (e) {
                    reply.postMessage({ id: data.id, error: (e as Error).message });
                }
            };
            child?.postMessage('vizzy-library', target.origin, [channel.port2]);
            if (share)
                void workspace<{
                    layout: {
                        columns: number;
                        rows: number;
                        screenWidth: number;
                        screenHeight: number;
                    };
                    slides: {
                        id: string;
                        name: string;
                        program?: {
                            kind: string;
                            cue?: string;
                            parameters?: Record<string, unknown>;
                        };
                    }[];
                }>(id, 'presentation?format=' + encodeURIComponent(format))
                    .then((data) => {
                        if (port !== reply) return;
                        reply.postMessage({
                            type: 'vizzy-slides',
                            layout: data.layout,
                            slides: data.slides.map(({ id: slideId, name, program }) => ({
                                id: slideId,
                                name,
                                ...(program?.kind === 'slide'
                                    ? { cue: program.cue, parameters: program.parameters }
                                    : {})
                            }))
                        });
                    })
                    .catch((error: Error) => {
                        if (port !== reply) return;
                        reply.postMessage({ type: 'vizzy-slides', error: error.message });
                        toast.error(error.message);
                        disconnect.current();
                        setConnected(false);
                    });
            setConnected(true);
        }
        window.addEventListener('message', ready);
        const watch = window.setInterval(() => {
            if (child.closed) {
                disconnect.current();
                setHash('');
                setConnected(false);
            }
        }, 1000);
        disconnect.current = () => {
            window.clearInterval(watch);
            window.removeEventListener('message', ready);
            port?.close();
            port = undefined;
        };
    }
    return (
        <div className="space-y-2 border-t pt-3">
            <h4 className="font-semibold">Local preview</h4>
            {connected && <output className="block">Connected · Only on this computer</output>}
            <p>
                Run <code>bun run vizzy dev</code> in your clone. Only connect a trusted project. It
                can read every linked file while this panel is open.
            </p>
            <div className="flex flex-wrap items-center gap-2">
                {!hash && (
                    <label className="flex items-start gap-2">
                        <input
                            type="checkbox"
                            checked={share}
                            onChange={(e) => setShare(e.target.checked)}
                        />
                        Include draft slide names, cues, parameters and wall layout
                    </label>
                )}
                {!hash ? (
                    <Button
                        disabled={busy}
                        onClick={async () => {
                            setBusy(true);
                            try {
                                setHash(
                                    (
                                        await workspace<{ hash: string }>(
                                            id,
                                            'library-snapshot',
                                            'POST'
                                        )
                                    ).hash
                                );
                            } catch (e) {
                                toast.error((e as Error).message);
                            } finally {
                                setBusy(false);
                            }
                        }}
                    >
                        {busy ? 'Preparing media…' : 'Prepare preview'}
                    </Button>
                ) : (
                    <>
                        <input
                            className="rounded border bg-bg p-2"
                            aria-label="Local preview URL"
                            value={url}
                            onChange={(e) => setUrl(e.target.value)}
                        />
                        <Button onClick={open}>Open local preview</Button>
                        {connected && (
                            <Button
                                variant="outline"
                                onClick={() => {
                                    disconnect.current();
                                    setHash('');
                                    setConnected(false);
                                }}
                            >
                                Disconnect
                            </Button>
                        )}
                    </>
                )}
            </div>
        </div>
    );
}

export function WorkspaceAssets({
    id,
    tree,
    changed
}: {
    id: string;
    tree: Tree;
    changed: () => void;
}) {
    const project = id.split(':')[0];
    const uploads = useQuery(projectAssetsQueryOptions(project));
    const options =
        uploads.data?.filter((a) => a.projectId === project && !a.public && !a.hidden) ?? [];
    const [config, setConfig] = useState<Config>();
    const [path, setPath] = useState('');
    const [selected, setSelected] = useState('');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    useEffect(() => {
        void workspace<Config>(id, 'settings')
            .then(setConfig)
            .catch((e) => setError(e.message));
    }, [id]);
    const library = config?.value.library ?? {};
    const suggestions = librarySuggestions(options, library).filter(([, id]) =>
        options.some((a) => a.id === id && !isAssetProcessing(a) && !a.mediaFailure)
    );
    const files = tree.files.filter((f) => f.path.startsWith('assets/'));
    async function save(next: Record<string, string>) {
        if (!config) return;
        setBusy(true);
        setError('');
        try {
            setConfig(
                await workspace<Config>(id, 'settings', 'PUT', {
                    version: config.version,
                    value: { ...config.value, library: next }
                })
            );
            setPath('');
            setSelected('');
            changed();
            toast.success('Media links saved. They apply once the preview updates.');
        } catch (e) {
            setError((e as Error).message);
        } finally {
            setBusy(false);
        }
    }
    return (
        <section aria-label="Code assets" className="space-y-4 rounded-xl border bg-panel p-5">
            <div className="space-y-2">
                <h3 className="font-semibold">Library · {tree.refName ?? 'main'}</h3>
                <p>
                    Give uploaded files a path on this experiment so your code can use them. All
                    code in the release can read them. Click a path to copy the line to use in your
                    code.
                </p>
                {(error || uploads.error) && <p role="alert">{error || uploads.error?.message}</p>}
                {config && suggestions.length > 0 && (
                    <details>
                        <summary>Review {suggestions.length} suggested links</summary>
                        <p>
                            A double underscore in a file name becomes a folder (logo__dark.png →
                            logo/dark). Names already used or linked are skipped.
                        </p>
                        {suggestions.map(([path, id]) => (
                            <div key={path}>
                                {options.find((a) => a.id === id)?.name} → <code>{path}</code>
                            </div>
                        ))}
                        <Button
                            type="button"
                            disabled={
                                busy || Object.keys(library).length + suggestions.length > 100
                            }
                            onClick={() =>
                                void save({ ...library, ...Object.fromEntries(suggestions) })
                            }
                        >
                            Link these files
                        </Button>
                    </details>
                )}
                {Object.entries(library).map(([key, value]) => (
                    <div key={key} className="flex flex-wrap items-center gap-3">
                        <CopyPath path={key} />
                        <span className="break-all">
                            {options.find((a) => a.id === value)?.name ?? 'File no longer in Media'}
                        </span>
                        <Button
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                                setPath(key.slice(8));
                                setSelected(value);
                            }}
                        >
                            Replace
                        </Button>
                        <Button
                            variant="outline"
                            disabled={busy}
                            onClick={() => {
                                const next = { ...library };
                                delete next[key];
                                void save(next);
                            }}
                        >
                            Unlink
                        </Button>
                    </div>
                ))}
                <form
                    className="flex flex-wrap items-center gap-2"
                    onSubmit={(e) => {
                        e.preventDefault();
                        void save({ ...library, ['library/' + path]: selected });
                    }}
                >
                    <label>
                        library/
                        <input
                            className="rounded border bg-bg p-2"
                            aria-label="Library path"
                            required
                            maxLength={152}
                            pattern={String.raw`[a-zA-Z0-9_\-]+(\/[a-zA-Z0-9_\-]+)*`}
                            title="Use letters, digits, underscores and hyphens separated by /"
                            placeholder="branding/logo"
                            value={path}
                            onChange={(e) => setPath(e.target.value)}
                        />
                    </label>
                    <select
                        className="max-w-full rounded border bg-bg p-2"
                        aria-label="Media file"
                        required
                        value={selected}
                        onChange={(e) => setSelected(e.target.value)}
                    >
                        <option value="">Choose a media file</option>
                        {options.map((a) => (
                            <option key={a.id} value={a.id}>
                                {a.folder ? a.folder + '/' : ''}
                                {a.name} · {a.id.slice(-6)}
                            </option>
                        ))}
                    </select>
                    <Button
                        type="submit"
                        disabled={!config || busy || !options.some((a) => a.id === selected)}
                    >
                        {library['library/' + path] ? 'Replace link' : 'Link file'}
                    </Button>
                </form>
            </div>
            <div className="space-y-2 border-t pt-3">
                <h3 className="font-semibold">
                    Files in code ·{' '}
                    {tree.dirty ? 'not saved yet' : tree.commit.slice(0, 8) || 'no saved versions'}
                </h3>
                {files.length ? (
                    files.map((f) => (
                        <div key={f.path}>
                            <CopyPath path={f.path} /> · {f.size} bytes
                        </div>
                    ))
                ) : (
                    <p>
                        Commit text files under <code>assets/</code> to use them directly from Git.
                    </p>
                )}
            </div>
            {config && <LocalPreview key={config.version} id={id} />}
        </section>
    );
}
