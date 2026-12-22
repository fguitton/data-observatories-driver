import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';

import { db } from '@repo/db';
import type { Browser } from 'playwright';

import { objectStore } from '../../lib/assetStorage';
import { verifyWorkerStorage } from '../../lib/libraryIdentity';
import { ASSET_DIR } from '../../lib/serverVariables';
import { collections } from '../collections';
import { checkBundle, captureRoot, captureTile, startBrowser } from './browser';
import { compose } from './compose';
import { prepare } from './prepare';
import { lease, queue, type Job } from './queue';

const jobs = queue(collections.captures);
export function startCaptureWorker() {
    const setting = process.env.VIZZY_CAPTURE_WORKER;
    if (setting === '0' || (!setting && !existsSync(captureRoot()))) return async () => {};
    const id = randomUUID();
    let catchUp: Promise<void> | undefined;
    let stopped = false,
        active: Promise<void> | undefined,
        browser: Browser | undefined;
    let problem: string | undefined,
        prepared: string | undefined,
        working = false;
    let timer: ReturnType<typeof setTimeout>;
    const report = async () => {
        if (stopped) return;
        await collections.captureWorkers.replaceOne(
            { _id: id },
            { busy: working, expires: new Date(Date.now() + 45000), problem },
            { upsert: true }
        );
    };
    const beat = setInterval(() => void report().catch(() => {}), 15000);
    async function run(job: Job, renderer: string) {
        const start = Date.now();
        let lost = false;
        const cancel = () => {
            lost = true;
            void browser?.close().catch(() => {});
        };
        const heartbeat = setInterval(
            () =>
                void jobs
                    .renew(job)
                    .then((ok) => {
                        if (!ok) cancel();
                    })
                    .catch(cancel),
            lease / 3
        );
        const deadline = setTimeout(cancel, 300000);
        try {
            if (job.attempts > 3) throw Error('Retry limit');
            const { scene, repo, resources, fingerprint } = await prepare(job, renderer);
            const match = await collections.captures.findOne({
                schema: 1,
                project: job.project,
                status: 'ready',
                'picture.fingerprint': fingerprint
            });
            if (match?.picture) {
                await jobs.finish(job, match.picture);
                return;
            }
            if (lost || stopped) return;
            browser = await startBrowser();
            const output = await compose(scene.layout, (col, row) =>
                captureTile(browser!, scene, col, row, resources)
            );
            if (lost || stopped || !(await jobs.renew(job))) return;
            const [image, thumbnail] = await Promise.all([
                repo.put(output.image),
                repo.put(output.thumbnail)
            ]);
            await jobs.finish(job, {
                image,
                thumbnail,
                fingerprint,
                width: output.width,
                height: output.height,
                source: scene.data?.source,
                updated: scene.data?.updated,
                duration: Date.now() - start
            });
        } catch (e) {
            if (stopped) return;
            const message = e instanceof Error ? e.message : '';
            const reason =
                message.includes('launch') ||
                message.includes('sandbox') ||
                message.includes('Executable')
                    ? 'Browser unavailable'
                    : /data|snapshot|sample/i.test(message)
                      ? 'Preview data unavailable'
                      : /[Tt]imeout|readiness/.test(message) || lost
                        ? 'Display timed out'
                        : /media|External|resource/.test(message)
                          ? 'Media or external page unavailable'
                          : 'Could not render saved slide';
            if (reason === 'Browser unavailable') {
                problem = reason;
                prepared = undefined;
            }
            await jobs.fail(job, reason);
        } finally {
            clearInterval(heartbeat);
            clearTimeout(deadline);
            await browser?.close().catch(() => {});
            browser = undefined;
        }
    }
    async function backfill() {
        const { dbCol } = await import('../collections');
        const { schedulePublication } = await import('./schedule');
        const projects = await dbCol.projects.find({
            deletedAt: { $exists: false },
            'stages.publishedCommitId': { $type: ['objectId', 'string'] }
        });
        for (const project of projects) {
            for (const stage of project.stages) {
                if (stopped) return;
                if (stage.publishedCommitId && !stage.archivedAt)
                    await schedulePublication(stage.publishedCommitId);
            }
        }
    }
    async function tick() {
        let wait = 2500;
        try {
            if (!prepared) {
                const renderer = await checkBundle();
                try {
                    const probe = await startBrowser();
                    await probe.close();
                } catch {
                    problem = 'Browser unavailable. Check the Chromium installation and sandbox.';
                    await report().catch(() => {});
                    wait = 60000;
                    return;
                }
                await Promise.all([
                    collections.captures.createIndex({
                        schema: 1,
                        status: 1,
                        priority: -1,
                        created: 1
                    }),
                    collections.captures.createIndex(
                        { project: 1, 'picture.fingerprint': 1 },
                        { sparse: true },
                        {}
                    ),
                    collections.captureWorkers.createIndex(
                        { expires: 1 },
                        { expireAfterSeconds: 0 },
                        {}
                    )
                ]);
                prepared = renderer;
                problem = undefined;
                catchUp = backfill().catch(() =>
                    console.warn('[Capture] Published slide catch-up deferred')
                );
                await report();
            }
            if (stopped) return;
            await verifyWorkerStorage(db, objectStore(), ASSET_DIR);
            if (stopped) return;
            const job = await jobs.claim();
            if (job) {
                working = true;
                problem = undefined;
                await report();
                await run(job, prepared);
                working = false;
                wait = problem ? 30000 : 150;
                await report();
            }
        } catch {
            working = false;
            problem = prepared
                ? 'Capture queue unavailable'
                : 'Capture build or indexes unavailable';
            wait = 30000;
            await report().catch(() => {});
        } finally {
            if (!stopped)
                timer = setTimeout(() => {
                    active = tick();
                }, wait);
        }
    }
    active = tick();
    return async () => {
        stopped = true;
        clearTimeout(timer);
        clearInterval(beat);
        await browser?.close().catch(() => {});
        await active;
        await catchUp;
        await collections.captureWorkers.deleteOne({ _id: id }).catch(() => {});
    };
}
