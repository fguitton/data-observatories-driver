import { ImageIcon, TextTIcon } from '@phosphor-icons/react';
import type { ReactNode } from 'react';

/** One starter's look; the editor gives *Live element*, a link, the same. */
export const STARTER =
    'flex min-w-28 flex-col items-center gap-2 rounded-box border border-line-2 bg-raised/90 px-5 py-4 text-body text-text shadow-pop backdrop-blur-sm hover:bg-hover focus-visible:outline-2 focus-visible:outline-accent [&_svg]:size-6';

/**
 * A slide with nothing on it yet (prototype S05 empty-slide, flow review 18): Text, Media and Live
 * element in the middle of the stage. *Live element* opens Split to write one, so the editor
 * passes it in as its link.
 */
export function EmptySlideStarters({
    onText,
    onMedia,
    live
}: {
    onText: () => void;
    onMedia: () => void;
    live: ReactNode;
}) {
    return (
        <div className="pointer-events-none absolute inset-0 z-10 grid place-items-center">
            <fieldset aria-label="Add to this slide" className="pointer-events-auto flex gap-3">
                <button type="button" className={STARTER} onClick={onText}>
                    <TextTIcon aria-hidden />
                    Text
                </button>
                <button type="button" className={STARTER} onClick={onMedia}>
                    <ImageIcon aria-hidden />
                    Media
                </button>
                {live}
            </fieldset>
        </div>
    );
}
