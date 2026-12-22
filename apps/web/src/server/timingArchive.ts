import { wallTimingCollections } from '@repo/db/project-library';
import { ObjectId, type Db } from 'mongodb';

import { buildInfo } from '~/lib/buildInfo';
import { sampleKeys, type ScreenTiming } from '~/lib/timingProbe';
import { observedGrid, wallGeometry } from '~/lib/wallGeometry';

const retention = 24 * 60 * 60 * 1000;
const settleMs = 3000;
type Session = {
    _id: string;
    wall: string;
    started: number;
    until: number;
    stopped?: number;
    expires: Date;
    layout: ReturnType<typeof wallGeometry>;
    layoutSource: 'configured' | 'observed' | 'unknown';
    overlay: boolean;
    lost?: number;
    version: 1;
    fields: string[];
    build: typeof buildInfo;
};
type Batch = {
    _id: ObjectId;
    session: string;
    expires: Date;
    gateway: string;
    rows: [number, number, number, string, ...number[]][];
};

// Keep this separate from the walls collection. One run may span several gateways
// and many thousands of samples. Neither the bus nor a wall update waits for a flush.
export class TimingArchive {
    private sessions;
    private batches;
    private queue = new Map<string, Batch>();
    private connections = new WeakMap<object, string>();
    private indexes?: Promise<unknown>;
    private pending = 0;
    private gateway = crypto.randomUUID();
    constructor(
        db: Db,
        private now: () => number = Date.now
    ) {
        const storage = wallTimingCollections<Session, Batch>(db);
        this.sessions = storage.sessions;
        this.batches = storage.batches;
    }
    async start(
        wall: string,
        layoutTemplate: Session['layout'],
        screens: { col: number; row: number }[],
        overlay: boolean
    ) {
        this.indexes ??= Promise.all([
            this.sessions.createIndex({ expires: 1 }, { expireAfterSeconds: 0 }, {}),
            this.batches.createIndex({ expires: 1 }, { expireAfterSeconds: 0 }, {}),
            this.sessions.createIndex({ wall: 1, started: -1 }),
            this.batches.createIndex({ session: 1, _id: 1 })
        ]).catch((e) => {
            this.indexes = undefined;
            throw e;
        });
        await this.indexes;
        const started = this.now();
        const until = started + 300000;
        const observedLayout = observedGrid(screens);
        const session: Session = {
            _id: crypto.randomUUID(),
            wall,
            started,
            until,
            overlay,
            version: 1,
            build: buildInfo,
            fields: ['received', 'col', 'row', 'connection', ...sampleKeys],
            layout: wallGeometry({ layoutTemplate, observedLayout }),
            layoutSource: layoutTemplate ? 'configured' : observedLayout ? 'observed' : 'unknown',
            expires: new Date(until + retention)
        };
        await this.sessions.insertOne(session);
        return session;
    }
    async discard(id: string) {
        await this.sessions.deleteOne({ _id: id });
    }
    async stop(id: string, at: number) {
        await this.sessions.updateOne({ _id: id }, { $min: { stopped: at } });
    }
    capture(session: string, peer: object, col: number, row: number, sample: ScreenTiming) {
        let batch = this.queue.get(session);
        if (!batch) {
            batch = {
                _id: new ObjectId(),
                session,
                expires: new Date(sample.until + retention),
                gateway: this.gateway,
                rows: []
            };
            this.queue.set(session, batch);
            const queued = batch;
            setTimeout(() => {
                if (this.queue.get(session) === queued) void this.flush(session);
            }, 250);
        }
        let connection = this.connections.get(peer);
        if (!connection) {
            connection = crypto.randomUUID();
            this.connections.set(peer, connection);
        }
        batch.rows.push([
            sample.received,
            col,
            row,
            connection,
            ...sampleKeys.map((key) => sample[key])
        ]);
        if (batch.rows.length >= 256) void this.flush(session);
    }
    async flush(session: string) {
        const batch = this.queue.get(session);
        if (!batch) return;
        this.queue.delete(session);
        // Bound pending writes when a database is slow. Never block playback.
        if (this.pending >= 32) {
            this.noteLoss(session, batch.rows.length);
            return;
        }
        this.pending++;
        try {
            await this.batches.insertOne(batch);
        } catch {
            this.noteLoss(session, batch.rows.length);
        } finally {
            this.pending--;
        }
    }
    private noteLoss(id: string, count: number) {
        console.warn('[wall timing] Could not store a sample batch', count);
        void this.sessions.updateOne({ _id: id }, { $inc: { lost: count } }).catch(() => {});
    }
    async list(wall: string) {
        const now = this.now();
        const runs = await this.sessions
            .find({ wall, expires: { $gt: new Date(now) } })
            .sort({ started: -1 })
            .limit(300)
            .toArray();
        return runs.map((s) => ({
            id: s._id,
            started: s.started,
            ended: s.stopped ?? s.until,
            ready: now >= (s.stopped ?? s.until) + settleMs,
            expires: s.expires.getTime(),
            lost: s.lost ?? 0
        }));
    }
    async page(wall: string, id: string, after?: string) {
        const now = this.now();
        const s = await this.sessions.findOne({ _id: id, wall, expires: { $gt: new Date(now) } });
        if (!s) throw Error('This recording is unavailable or has expired.');
        const ended = s.stopped ?? s.until;
        if (now < ended + settleMs)
            throw Error('This recording is still finishing. Try again in a few seconds.');
        // Bound each server function response even on unusually large walls.
        const cursor = this.batches
            .find({ session: id, ...(after ? { _id: { $gt: new ObjectId(after) } } : {}) })
            .sort({ _id: 1 })
            .batchSize(4);
        const batches: Pick<Batch, 'gateway' | 'rows'>[] = [];
        let count = 0,
            next: string | null = null;
        try {
            for await (const batch of cursor) {
                const rows = batch.rows.filter((r) => r[0] >= s.started && r[0] <= ended);
                batches.push({ gateway: batch.gateway, rows });
                count += rows.length;
                if (count >= 1000 || batches.length >= 256) {
                    next = batch._id.toHexString();
                    break;
                }
            }
        } finally {
            await cursor.close();
        }
        return {
            header: {
                version: s.version,
                build: s.build,
                started: s.started,
                ended,
                scheduledEnd: s.until,
                overlay: s.overlay,
                layout: s.layout,
                layoutSource: s.layoutSource,
                fields: s.fields,
                lost: s.lost ?? 0
            },
            batches,
            next
        };
    }
}
