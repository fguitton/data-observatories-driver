import { expect, test } from 'bun:test';

import {
    PresentationStopRefused,
    mayStopPresentation,
    presenterOf,
    stopPresentation,
    type StopSources,
    type WallForStop
} from './presentationStop';

const operator = { email: 'operator@example.test', role: 'operator' };
const admin = { email: 'admin@example.test', role: 'admin' };
const editor = { email: 'editor@example.test', role: 'user' };
const unknown = { email: 'unknown@example.test', role: 'superuser' };

function walls(wall: WallForStop, options: { loop?: string } = {}) {
    const released: Array<[string, number]> = [];
    const resumed: string[] = [];
    const recorded: Parameters<StopSources['record']>[0][] = [];
    const sources: StopSources = {
        wall: async (wallId) => (wallId === wall.wallId ? wall : null),
        liveOwner: async (_wallId, revision) =>
            revision === wall.bindingRevision ? 'presenter@example.test' : null,
        personName: async (email) => (email === 'presenter@example.test' ? 'Pat Presenter' : null),
        projectName: async () => 'Harbour Study',
        loopNow: async () => options.loop ?? null,
        release: async (wallId, revision) => {
            released.push([wallId, revision]);
            return true;
        },
        record: async (entry) => {
            recorded.push(entry);
        },
        resumeLoop: () => {
            resumed.push(wall.wallId);
        }
    };
    return { sources, released, recorded, resumed };
}

const live: WallForStop = {
    wallId: 'lobby',
    name: 'Lobby',
    boundSource: 'live',
    boundProjectId: 'p1',
    bindingRevision: 7
};

async function refused(work: Promise<unknown>) {
    try {
        await work;
        return false;
    } catch (error) {
        return error instanceof PresentationStopRefused;
    }
}

test('the wall page is for whoever manages walls; Studio’s stop is for administrators only', async () => {
    expect(mayStopPresentation(operator, 'wall')).toBe(true);
    expect(mayStopPresentation(admin, 'wall')).toBe(true);
    expect(mayStopPresentation(admin, 'studio')).toBe(true);
    for (const actor of [operator, editor, unknown, null])
        expect(mayStopPresentation(actor, 'studio')).toBe(false);
    for (const actor of [editor, unknown, null])
        expect(mayStopPresentation(actor, 'wall')).toBe(false);

    for (const actor of [editor, operator]) {
        const { sources, released, recorded } = walls(live);
        expect(
            await refused(
                stopPresentation(actor, { wallId: 'lobby', revision: 7, via: 'studio' }, sources)
            )
        ).toBe(true);
        expect(released).toEqual([]);
        expect(recorded).toEqual([]);
    }
});

test('the confirmation names the wall, the project and who presents it', async () => {
    expect(await presenterOf('lobby', walls(live).sources)).toEqual({
        wallId: 'lobby',
        wallName: 'Lobby',
        revision: 7,
        source: 'live',
        projectId: 'p1',
        projectName: 'Harbour Study',
        presenterEmail: 'presenter@example.test',
        presenterName: 'Pat Presenter',
        loopResumes: null
    });
    const overrun = await presenterOf('lobby', walls(live, { loop: 'Foyer' }).sources);
    expect(overrun?.loopResumes).toBe('Foyer');
    const gallery = await presenterOf('lobby', walls({ ...live, boundSource: 'gallery' }).sources);
    expect(gallery?.presenterEmail).toBeNull();
    expect(gallery?.source).toBe('gallery');
    // Nothing shown, or a signage loop: nothing this stop may end.
    expect(await presenterOf('lobby', walls({ ...live, boundProjectId: null }).sources)).toBeNull();
    expect(
        await presenterOf('lobby', walls({ ...live, boundSource: 'signage' }).sources)
    ).toBeNull();
});

test('an operator’s clear ends what it named and records who stopped whose presentation', async () => {
    const { sources, released, recorded } = walls(live);
    await stopPresentation(operator, { wallId: 'lobby', revision: 7, via: 'wall' }, sources);
    expect(released).toEqual([['lobby', 7]]);
    expect(recorded).toEqual([
        {
            actorId: 'operator@example.test',
            wallId: 'lobby',
            projectId: 'p1',
            changes: {
                via: 'wall',
                roomAsked: false,
                source: 'live',
                presenter: 'presenter@example.test',
                presenterName: 'Pat Presenter',
                loopResumes: null
            }
        }
    ]);
});

test('a stop ends only the presentation it named, and never a signage loop', async () => {
    const moved = walls(live);
    let message = '';
    try {
        await stopPresentation(
            admin,
            { wallId: 'lobby', revision: 6, via: 'studio' },
            moved.sources
        );
    } catch (error) {
        message = (error as Error).message;
    }
    expect(message).toContain('What this display shows has just changed');
    expect(moved.released).toEqual([]);

    const signage = walls(
        { ...live, boundSource: 'signage', boundProjectId: 'loop-project' },
        { loop: 'Foyer' }
    );
    for (const via of ['wall', 'studio'] as const) {
        let refusal = '';
        try {
            await stopPresentation(admin, { wallId: 'lobby', revision: 7, via }, signage.sources);
        } catch (error) {
            expect(error).toBeInstanceOf(PresentationStopRefused);
            refusal = (error as Error).message;
        }
        expect(refusal).toBe(
            'This display is showing a signage loop. Take it out of the loop to clear it.'
        );
    }
    expect(signage.released).toEqual([]);
    expect(signage.recorded).toEqual([]);
    expect(signage.resumed).toEqual([]);
});

test('a presentation running past a loop’s start is ended by the usual stoppers, and the loop takes the display at once (decision 120)', async () => {
    for (const [actor, via] of [
        [operator, 'wall'],
        [admin, 'wall'],
        [admin, 'studio']
    ] as const) {
        const overrun = walls(live, { loop: 'Foyer' });
        const stopped = await stopPresentation(
            actor,
            { wallId: 'lobby', revision: 7, via },
            overrun.sources
        );
        expect(stopped.loopResumes).toBe('Foyer');
        expect(overrun.released).toEqual([['lobby', 7]]);
        expect(overrun.resumed).toEqual(['lobby']);
        expect(overrun.recorded).toEqual([
            {
                actorId: actor.email,
                wallId: 'lobby',
                projectId: 'p1',
                changes: {
                    via,
                    roomAsked: false,
                    source: 'live',
                    presenter: 'presenter@example.test',
                    presenterName: 'Pat Presenter',
                    loopResumes: 'Foyer'
                }
            }
        ]);
    }

    const gallery = walls({ ...live, boundSource: 'gallery' }, { loop: 'Foyer' });
    await stopPresentation(
        operator,
        { wallId: 'lobby', revision: 7, via: 'wall' },
        gallery.sources
    );
    expect(gallery.released).toEqual([['lobby', 7]]);
    expect(gallery.resumed).toEqual(['lobby']);
});

test('during an overrun, people without walls.manage still cannot stop the presentation', async () => {
    for (const [actor, via] of [
        [editor, 'wall'],
        [unknown, 'wall'],
        [editor, 'studio'],
        [operator, 'studio']
    ] as const) {
        const overrun = walls(live, { loop: 'Foyer' });
        expect(
            await refused(
                stopPresentation(actor, { wallId: 'lobby', revision: 7, via }, overrun.sources)
            )
        ).toBe(true);
        expect(overrun.released).toEqual([]);
        expect(overrun.recorded).toEqual([]);
        expect(overrun.resumed).toEqual([]);
    }
});
