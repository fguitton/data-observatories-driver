import { collections } from '../collections';

export async function captureStatus() {
    const filter = { schema: 1 as const };
    const [workers, waiting, failed, recent, total] = await Promise.all([
        collections.captureWorkers
            .find({ expires: { $gt: new Date() } })
            .limit(100)
            .toArray(),
        collections.captures.countDocuments({ ...filter, status: { $in: ['queued', 'running'] } }),
        collections.captures
            .find({ ...filter, status: 'failed' })
            .sort({ created: -1 })
            .limit(8)
            .toArray(),
        collections.captures.findOne({ ...filter, status: 'ready' }, { sort: { created: -1 } }),
        collections.captures.countDocuments({ ...filter, status: 'failed' })
    ]);
    return {
        workers: workers.length,
        busy: workers.filter((w) => w.busy).length,
        waiting,
        total,
        problem: workers.find((w) => w.problem)?.problem,
        ms: recent?.picture?.duration,
        failed: failed.map((j) => ({
            id: j._id,
            project: j.project,
            slide: j.slide,
            problem: j.problem
        }))
    };
}
