import type { StageLayout } from '@repo/db/schema';

import type { Layer, SlideProgram } from './types';

export type CaptureScene = {
    layout: StageLayout;
    project: string;
    commit: string;
    slide: string;
    slides: { id: string; name: string }[];
    layers: Layer[];
    program?: SlideProgram;
    entries: Record<string, { code: string; defaults?: Record<string, unknown> }>;
    fonts: { name: string; url: string }[];
    now: number;
    elapsed: number;
    data?: {
        value: unknown;
        updated: number;
        sequence: number;
        source: 'snapshot' | 'simulation' | 'sample';
    };
};
