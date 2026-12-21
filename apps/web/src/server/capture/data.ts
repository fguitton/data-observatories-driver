import type { Collection } from 'mongodb';

import type { CaptureScene } from '~/lib/capture';
import { navigateSlide } from '~/lib/slideNavigation';

import type { Bundle } from '../workspace/build';
import { invokeForProject } from '../workspace/isolate';
import type { Run } from '../workspace/runs';
import type { Repository } from '../workspace/store';

type Data = NonNullable<CaptureScene['data']>;
type Input = Pick<CaptureScene, 'commit' | 'slide' | 'program' | 'now' | 'elapsed'>;
/** Existing checkpoints outlive leases. Only forward deliberately approved public fields. */
export function permitted(
    run: Pick<Run, 'state' | 'updated' | 'sequence'> | null
): Data | undefined {
    if (!run?.updated || !run.state) return;
    const state = JSON.parse(run.state);
    if (state?.preview !== true || state.public == null) return;
    return {
        source: 'snapshot',
        updated: run.updated.getTime(),
        sequence: run.sequence ?? 1,
        value: state.public
    };
}

export async function captureData(
    runs: Collection<Run>,
    repo: Repository,
    bundle: Bundle,
    artifact: string,
    scene: Input,
    invoke = invokeForProject
) {
    const backend = bundle.programs.find((p) => p.kind === 'backend');
    const projection = { state: 1, sequence: 1, updated: 1 };
    const fresh = new Date(Date.now() - 30 * 86400000);
    if (backend) {
        const last = permitted(
            await runs.findOne(
                {
                    project: repo.id,
                    _id: { $regex: '^' + scene.commit + ':backend:' },
                    'capture.artifact': artifact,
                    'capture.slide': scene.slide,
                    updated: { $gt: fresh }
                },
                { projection, sort: { updated: -1 }, readConcern: { level: 'majority' } }
            )
        );
        if (last) return last;
    }
    const sample = bundle.assets?.['assets/preview.json'];
    if (sample) {
        const bytes = await repo.read(sample);
        if (bytes.length > 256 * 1024) throw Error('Preview sample too large');
        return {
            source: 'sample',
            updated: 0,
            sequence: 1,
            value: JSON.parse(bytes.toString())
        } satisfies Data;
    }
    if (!backend) return;
    const services: Record<string, unknown> = Object.create(null);
    const common = {
        now: scene.now,
        source: bundle.commit,
        type: 'start',
        feeds: {},
        generation: 1
    };
    // Deliberately cold and disposable. Never open production storage, trigger tasks or fetch inputs.
    let updated = 0;
    for (const service of bundle.programs.filter((p) => p.kind === 'service')) {
        const contract = bundle.services?.[service.name]?.version;
        const live =
            contract &&
            permitted(
                await runs.findOne(
                    {
                        _id: repo.id + ':service:' + service.name,
                        project: repo.id,
                        contract,
                        updated: { $gt: fresh },
                        source: bundle.commit
                    },
                    { projection, readConcern: { level: 'majority' } }
                )
            );
        if (live) {
            services[service.name] = live.value;
            updated = updated ? Math.min(updated, live.updated) : live.updated;
        } else {
            const state = (await invoke(repo.id, service.code, undefined, {}, common)) as {
                public?: unknown;
            } | null;
            services[service.name] = state?.public ?? null;
        }
    }
    const transition = navigateSlide(undefined, {
        slideId: scene.slide,
        commitId: scene.commit,
        program: scene.program,
        navigation: { launchId: scene.commit, sequence: 1, effectiveAt: scene.now - scene.elapsed }
    })!.event;
    const output = (await invoke(
        repo.id,
        backend.code,
        undefined,
        {},
        {
            ...common,
            wall: 'capture',
            slide: scene.slide,
            commands: [],
            transitions: [transition],
            services
        },
        []
    )) as { result?: { public?: unknown } };
    if (output?.result?.public == null) throw Error('No preview data');
    return {
        source: 'simulation',
        updated,
        sequence: 1,
        value: output.result.public
    } satisfies Data;
}
