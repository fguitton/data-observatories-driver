import { Button } from '@repo/ui/components/button';
import { useMemo, useState } from 'react';

import { mergeDraft } from '~/lib/draftMerge';
import { assemble, conflictParts, type ConflictItem, type ReviewChoice } from '~/lib/mergeReview';

function Value({ text }: { text: string }) {
    return (
        <span className="min-w-0 font-mono text-sm break-words whitespace-pre-wrap">
            {/^#[a-f0-9]{6}$/i.test(text) && (
                <span
                    aria-hidden
                    className="mr-1 inline-block size-3 rounded-sm border"
                    style={{ backgroundColor: text }}
                />
            )}
            {text || '(empty)'}
        </span>
    );
}

export function MergeConflictCard({
    item,
    branch,
    choice,
    shared,
    choose
}: {
    item: ConflictItem;
    branch: string;
    choice?: ReviewChoice;
    shared?: ReviewChoice;
    choose: (value: ReviewChoice) => void;
}) {
    const { key, file, values } = item;
    const [hunks, setHunks] = useState<Record<number, 'main' | 'branch'>>({});
    const parts = useMemo(() => (file ? conflictParts(file.combined) : []), [file]);
    const combined = useMemo(
        () => (file ? mergeDraft(file.base, file.main, file.branch) : undefined),
        [file]
    );
    const manual = choice && 'text' in choice ? choice.text : undefined;
    const apply = (text: string) => choose({ key, text });
    const proposal = combined ?? assemble(parts, hunks);
    return (
        <fieldset className="flex min-w-0 flex-col gap-2 rounded-md border p-3">
            <legend className="px-1 font-medium break-words">{item.what}</legend>
            {values && (
                <p className="text-text-2">
                    Before · <Value text={values.base} />
                </p>
            )}
            <div className="grid gap-2 sm:grid-cols-2">
                {(['main', 'branch'] as const).map((side) => (
                    <label
                        key={side}
                        className="flex min-w-0 cursor-pointer flex-col gap-1 rounded-md border p-2 has-checked:border-current"
                    >
                        <span className="flex items-center gap-2 break-all">
                            <input
                                type="radio"
                                name={key}
                                checked={
                                    choice !== undefined && 'side' in choice && choice.side === side
                                }
                                onChange={() => choose({ key, side })}
                            />
                            {side === 'main' ? 'Keep main’s' : 'Use ' + branch + '’s'}
                            {file ? ' entire file' : ''}
                        </span>
                        {values && <Value text={values[side]} />}
                        {file && <pre className="max-h-28 overflow-auto text-xs">{file[side]}</pre>}
                    </label>
                ))}
            </div>
            {file && (
                <>
                    <details>
                        <summary className="cursor-pointer">Original file</summary>
                        <pre className="max-h-32 overflow-auto text-xs">{file.base}</pre>
                    </details>
                    {combined === undefined &&
                        parts.map((p, i) =>
                            typeof p === 'string' ? null : (
                                <div className="grid gap-2 sm:grid-cols-2" key={i}>
                                    {(['main', 'branch'] as const).map((side) => (
                                        <label key={side} className="min-w-0 rounded border p-2">
                                            <input
                                                type="radio"
                                                name={key + '/' + i}
                                                checked={hunks[i] === side}
                                                onChange={() =>
                                                    setHunks((old) => ({ ...old, [i]: side }))
                                                }
                                            />
                                            {' Keep this change from ' +
                                                (side === 'main' ? 'main' : branch)}
                                            <pre className="max-h-28 overflow-auto text-xs">
                                                {p[side] || '(delete these lines)'}
                                            </pre>
                                        </label>
                                    ))}
                                </div>
                            )
                        )}
                    {proposal !== undefined && (
                        <Button size="sm" variant="outline" onClick={() => apply(proposal)}>
                            Use combined changes
                        </Button>
                    )}
                    <label className="flex flex-col gap-1">
                        <span>
                            {manual !== undefined
                                ? 'Using edited result'
                                : 'Edit a combined result'}
                        </span>
                        <textarea
                            className="min-h-32 rounded border bg-transparent p-2 font-mono text-xs"
                            spellCheck={false}
                            value={manual ?? proposal ?? file.combined}
                            onChange={(e) => apply(e.currentTarget.value)}
                        />
                    </label>
                </>
            )}
            {shared && (
                <details>
                    <summary className="cursor-pointer">Shared choice</summary>
                    {'text' in shared ? (
                        <pre className="max-h-40 overflow-auto text-xs">{shared.text}</pre>
                    ) : (
                        <p>{shared.side === 'main' ? 'Main' : branch}</p>
                    )}
                    <Button size="sm" variant="outline" onClick={() => choose(shared)}>
                        Use shared choice
                    </Button>
                </details>
            )}
        </fieldset>
    );
}
