import { randomUUID } from 'node:crypto';

import type { StageLayout } from '@repo/db/schema';
import type { Collection } from 'mongodb';

import type { CaptureScene } from '~/lib/capture';

import { digest } from '../workspace/store';

export type Picture = {
    image: string;
    thumbnail: string;
    width: number;
    height: number;
    fingerprint: string;
    source?: NonNullable<CaptureScene['data']>['source'];
    updated?: number;
    duration: number;
};
export type Target = {
    published?: boolean;
    project: string;
    version: string;
    commit: string;
    stage: string;
    slide: string;
    layout: StageLayout;
};
export type Job = Target & {
    _id: string;
    schema: 1;
    priority: number;
    created: Date;
    status: 'queued' | 'running' | 'ready' | 'failed';
    due: Date;
    attempts: number;
    owner?: string;
    problem?: string;
    picture?: Picture;
};
export const key = (commit: string, slide: string, published = false) =>
    digest(JSON.stringify([commit, slide, published]));
export const lease = 60000;
const majority = { writeConcern: { w: 'majority' as const } };
export function queue(jobs: Collection<Job>) {
    return {
        async schedule(target: Target, priority: number) {
            const _id = key(target.commit, target.slide, target.published);
            try {
                await jobs.updateOne(
                    { _id, schema: 1 },
                    {
                        $setOnInsert: {
                            ...target,
                            created: new Date(),
                            attempts: 0,
                            status: 'queued',
                            due: new Date(0)
                        },
                        $max: { priority }
                    },
                    { upsert: true, ...majority }
                );
            } catch (e) {
                if ((e as { code?: number }).code !== 11000) throw e;
            }
        },
        async claim() {
            return jobs.findOneAndUpdate(
                {
                    schema: 1,
                    status: { $in: ['queued', 'running'] },
                    $expr: { $lte: ['$due', '$$NOW'] }
                },
                [
                    {
                        $set: {
                            owner: randomUUID(),
                            status: 'running',
                            attempts: { $add: ['$attempts', 1] },
                            due: { $add: ['$$NOW', lease] }
                        }
                    }
                ],
                { ...majority, returnDocument: 'after', sort: { priority: -1, created: 1 } }
            );
        },
        async renew(job: Job) {
            return (
                (
                    await jobs.updateOne(
                        fence(job),
                        [{ $set: { due: { $add: ['$$NOW', lease] } } }],
                        majority
                    )
                ).matchedCount === 1
            );
        },
        async finish(job: Job, picture: Picture) {
            return (
                (
                    await jobs.updateOne(
                        fence(job),
                        { $set: { status: 'ready', picture }, $unset: { owner: '', problem: '' } },
                        majority
                    )
                ).matchedCount === 1
            );
        },
        async fail(job: Job, problem: string) {
            await jobs.updateOne(
                fence(job),
                [
                    {
                        $set: {
                            status: job.attempts >= 3 ? 'failed' : 'queued',
                            problem: { $literal: problem },
                            owner: '$$REMOVE',
                            due: { $add: ['$$NOW', 15000 * job.attempts] }
                        }
                    }
                ],
                majority
            );
        },
        async refreshPublished(project: string, commits: string[]) {
            const result = await jobs.updateMany(
                { schema: 1, project, published: true, commit: { $in: commits }, status: 'ready' },
                { $set: { status: 'queued', priority: 90, attempts: 0, due: new Date(0) } },
                majority
            );
            return result.modifiedCount;
        },
        async retry(id: string) {
            return (
                (
                    await jobs.updateOne(
                        { _id: id, schema: 1, status: 'failed' },
                        {
                            $set: { status: 'queued', priority: 90, attempts: 0, due: new Date(0) },
                            $unset: { problem: '' }
                        },
                        majority
                    )
                ).modifiedCount === 1
            );
        }
    };
}
function fence(job: Job) {
    if (!job.owner || job.status !== 'running') throw Error('Unclaimed capture');
    return {
        _id: job._id,
        schema: 1 as const,
        status: 'running' as const,
        owner: job.owner,
        $expr: { $gt: ['$due', '$$NOW'] }
    };
}
