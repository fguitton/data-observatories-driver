'use client';

import * as React from 'react';

import { Slider } from './slider';

type SymmetricSliderProps = {
    value: number;
    onValueChange: (value: number) => void;
    onInteractionChange?: (active: boolean) => void;
    min?: number;
    max?: number;
    step?: number;
    className?: string;
};

/**
 * Dynamic window centered around current value, constrained by [min, max].
 * For value=50 with min=10, this yields [10, 90].
 * For value=90 with min=10, this yields [10, 170].
 */
export function SymmetricSlider({
    value,
    onValueChange,
    onInteractionChange,
    min = 0,
    max = 100,
    step = 1,
    className
}: SymmetricSliderProps) {
    const clampedValue = Math.min(max, Math.max(min, value));
    const [interactionCenter, setInteractionCenter] = React.useState<number | null>(null);
    const windowCenter = interactionCenter ?? clampedValue;

    const halfRange = Math.max(step * 10, windowCenter - min);
    const dynamicMin = Math.max(min, Math.round(windowCenter - halfRange));
    const dynamicMax = Math.min(max, Math.round(windowCenter + halfRange));

    return (
        <div
            onPointerDownCapture={() => {
                setInteractionCenter(clampedValue);
                onInteractionChange?.(true);
            }}
            onPointerUpCapture={() => {
                setInteractionCenter(null);
                onInteractionChange?.(false);
            }}
            onPointerCancelCapture={() => {
                setInteractionCenter(null);
                onInteractionChange?.(false);
            }}
        >
            <Slider
                className={className}
                value={[clampedValue]}
                min={dynamicMin}
                max={dynamicMax}
                step={step}
                onValueChange={(next) => onValueChange(Array.isArray(next) ? next[0] : next)}
                onValueCommitted={() => {
                    setInteractionCenter(null);
                    onInteractionChange?.(false);
                }}
            />
        </div>
    );
}
