'use client';

import { CaretLeftIcon, CaretRightIcon } from '@phosphor-icons/react';
import { useState } from 'react';

import { Button } from './button';
import { ProjectImage } from './project-image';

/**
 * *Preview* in an open Gallery card (flow review 16): the presentation's own Gallery images, large
 * in the card, one at a time, stepped with Previous and Next at touch size.
 */
export function CardPreview({
    images,
    name
}: {
    images: Array<{ src: string; blurhash?: string }>;
    name: string;
}) {
    const [index, setIndex] = useState(0);
    const image = images[index];
    if (!image) return null;
    return (
        <figure
            aria-label={`Preview of ${name}`}
            className="relative aspect-[2.15/1] w-full overflow-hidden bg-stage"
        >
            <ProjectImage
                key={image.src}
                src={image.src}
                blurhash={image.blurhash}
                alt={`${name}, image ${index + 1} of ${images.length}`}
                className="h-full w-full"
                imgClassName="object-contain"
            />
            {images.length > 1 ? (
                <figcaption className="absolute inset-x-0 bottom-3 flex items-center justify-center gap-4">
                    <Button
                        variant="secondary"
                        size="icon-touch-primary"
                        className="rounded-full bg-scrim text-on-stage"
                        aria-label="Previous image"
                        disabled={index === 0}
                        onClick={() => setIndex(index - 1)}
                    >
                        <CaretLeftIcon />
                    </Button>
                    <span className="rounded-full bg-scrim px-3 py-1 text-body text-on-stage tabular-nums">
                        {index + 1} / {images.length}
                    </span>
                    <Button
                        variant="secondary"
                        size="icon-touch-primary"
                        className="rounded-full bg-scrim text-on-stage"
                        aria-label="Next image"
                        disabled={index === images.length - 1}
                        onClick={() => setIndex(index + 1)}
                    >
                        <CaretRightIcon />
                    </Button>
                </figcaption>
            ) : null}
        </figure>
    );
}
