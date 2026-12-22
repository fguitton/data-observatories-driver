import { expect, test } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, statSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { installationVersion } from '../../../packages/db/src/installation';
import {
    checkTransition,
    activate,
    configure,
    read,
    units,
    discover,
    images
} from '../src/deployment';

const refs = ['studio', 'image-worker', 'runtime'].map(
    (name) => 'ghcr.io/test/vizzy-' + name + '@sha256:' + '1'.repeat(64)
);
const first = ['1.0.0', ...refs].join('\n');
const next = first.replace('1.0.0', '1.1.0');
test('discovery rejects ambiguous networks and unpinned images', () => {
    const links = ['a', 'b'].map((ifname) => ({
        ifname,
        addr_info: [{ scope: 'global', local: '192.0.2.1' }]
    }));
    expect(() => discover(links)).toThrow();
    expect(discover(links, 'a')).toBe('192.0.2.1');
    expect(() => images(first.replace(/@sha256:.+$/, 'latest'))).toThrow();
});
test('activation restores the previous pair, supports legacy releases and keeps credentials private', async () => {
    const dir = mkdtempSync(tmpdir() + '/vizzy-test-');
    const apply = async (path: string, text?: string) => units(path, text);
    const ensure = () => {};
    try {
        configure(
            dir,
            '192.0.2.5',
            'SERVER_DATABASE_URL=test\nSERVER_AUTH_SECRET=auth\nSERVER_CONFIG_ENCRYPTION_KEY=config\nVIZZY_CLUSTER_SECRET=secret\nVITE_BASE_URL=https://example.org'
        );
        expect(read(dir + '/studio.env')).toContain('VIZZY_STORAGE_CONFIG=local');
        expect(read(dir + '/worker.env')).not.toContain('SECRET');
        expect(statSync(dir + '/studio.env').mode & 0o777).toBe(0o600);
        const unit = dir + '/.config/containers/systemd/vizzy-studio.container';
        const service = dir + '/.config/systemd/user/vizzy-supervisor.service';
        const legacy = first.slice(0, first.lastIndexOf('\n'));
        await activate(
            dir,
            legacy,
            apply,
            ensure,
            async () => {},
            () => {}
        );
        expect(existsSync(service)).toBeFalse();
        await activate(
            dir,
            first,
            apply,
            ensure,
            async () => {},
            () => {}
        );
        expect(read(unit)).toContain('StopTimeout=60');
        expect(read(unit)).toContain('TimeoutStopSec=90');
        expect(read(unit)).toContain('192.0.2.5:43100:43100');
        expect(read(unit)).toContain('/ipc:/run/vizzy:ro');
        expect(read(service)).toContain('/usr/bin/vizzy supervisor ' + refs[2]);
        await assert.rejects(
            activate(
                dir,
                next,
                async (path, text) => {
                    units(path, text);
                    if (text === next) throw Error('unhealthy');
                },
                ensure,
                async () => {},
                () => {}
            ),
            /unhealthy/
        );
        expect(read(dir + '/active')).toBe(first);
        expect(read(dir + '/previous')).toBe(legacy);
        await activate(
            dir,
            next,
            apply,
            ensure,
            async () => {},
            () => {}
        );
        await activate(
            dir,
            read(dir + '/previous'),
            apply,
            ensure,
            async () => {},
            () => {}
        );
        expect(read(dir + '/active')).toBe(first);
        expect(read(dir + '/previous')).toBe(next);
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('setup validates the tile backend before saving either environment', () => {
    const dir = mkdtempSync(tmpdir() + '/vizzy-storage-');
    const base =
        'SERVER_DATABASE_URL=test\nSERVER_AUTH_SECRET=auth\nSERVER_CONFIG_ENCRYPTION_KEY=config\nVIZZY_CLUSTER_SECRET=secret\nVITE_BASE_URL=https://example.org\n';
    try {
        expect(() =>
            configure(dir, '192.0.2.1', base + 'VIZZY_S3_ENDPOINT=http://weed:8333')
        ).toThrow('VIZZY_S3_BUCKET');
        expect(existsSync(dir + '/worker.env')).toBeFalse();
        expect(existsSync(dir + '/studio.env')).toBeFalse();
        configure(
            dir,
            '192.0.2.1',
            base +
                'VIZZY_S3_ENDPOINT=http://weed:8333\nVIZZY_S3_BUCKET=vizzy\nVIZZY_S3_ACCESS_KEY=test\nVIZZY_S3_SECRET_KEY=test'
        );
        expect(read(dir + '/worker.env')).toContain('VIZZY_S3_BUCKET=vizzy');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('activation and rollback refuse unknown images and partial database upgrades', () => {
    const labels = [String(installationVersion), String(installationVersion)];
    const ready = {
        _id: 'studio' as const,
        phase: 'ready' as const,
        target: installationVersion,
        version: installationVersion,
        updatedAt: new Date()
    };
    checkTransition(ready, labels, true);
    checkTransition({ ...ready, version: 6, target: 6 }, labels, false);
    expect(() => checkTransition({ ...ready, version: 6, target: 6 }, labels, true)).toThrow();
    checkTransition({ ...ready, version: 5, target: 5 }, labels, false);
    expect(() => checkTransition({ ...ready, version: 5, target: 5 }, labels, true)).toThrow();
    checkTransition(null, labels, false);
    checkTransition({ ...ready, version: 4, target: 4 }, labels, false);
    expect(() => checkTransition({ ...ready, version: 4, target: 4 }, labels, true)).toThrow();
    const old = { ...ready, version: 1, target: 1 };
    checkTransition(old, labels, false);
    checkTransition({ ...ready, version: 3, target: 3 }, labels, false);
    expect(() => checkTransition({ ...ready, version: 3, target: 3 }, labels, true)).toThrow();
    checkTransition({ ...ready, version: 2, target: 2 }, labels, false);
    expect(() => checkTransition({ ...ready, version: 2, target: 2 }, labels, true)).toThrow();
    expect(() => checkTransition(old, labels, true)).toThrow();
    expect(() => checkTransition(ready, ['1', '1'], true)).toThrow();
    for (const phase of ['checking', 'applying', 'verifying', 'blocked'] as const)
        expect(() => checkTransition({ ...ready, phase }, labels, true)).toThrow();
    expect(() => checkTransition(null, labels, true)).toThrow();
    expect(() =>
        checkTransition({ ...ready, version: installationVersion + 1 }, labels, false)
    ).toThrow();
    expect(() => checkTransition(ready, ['1', ''], false)).toThrow();
});

test('a failed fallback is stopped and preserves the activation, rollback and cleanup errors', async () => {
    const dir = mkdtempSync(tmpdir() + '/vizzy-stop-');
    const skip = () => {};
    const check = async () => {};
    try {
        await activate(dir, first, check, skip, check, skip);
        for (const failStop of [0, 1, 2]) {
            const steps: string[] = [];
            let stops = 0;
            const failed = Error('activation'),
                rollback = Error('rollback'),
                cleanup = Error('cleanup');
            await assert.rejects(
                activate(
                    dir,
                    next,
                    async (_, text) => {
                        steps.push(text === next ? 'candidate' : 'fallback');
                        throw text === next ? failed : rollback;
                    },
                    skip,
                    check,
                    () => {
                        steps.push('stop');
                        if (++stops === failStop) throw cleanup;
                    }
                ),
                (e: unknown) => {
                    assert(e instanceof AggregateError);
                    expect(e.errors).toEqual(
                        failStop === 1
                            ? [failed, cleanup]
                            : failStop === 2
                              ? [failed, rollback, cleanup]
                              : [failed, rollback]
                    );
                    expect(e.message).toContain(failStop ? 'Verify' : 'Services stopped');
                    return true;
                }
            );
            expect(steps).toEqual(
                failStop === 1 ? ['candidate', 'stop'] : ['candidate', 'stop', 'fallback', 'stop']
            );
            expect(read(dir + '/active')).toBe(first);
            expect(existsSync(dir + '/previous')).toBeFalse();
        }
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('worker asset directory follows Studio on configuration and reactivation', async () => {
    const { syncStorage } = await import('../src/storage');
    const dir = mkdtempSync(tmpdir() + '/vizzy-test-');
    try {
        configure(
            dir,
            '192.0.2.5',
            'SERVER_DATABASE_URL=test\nSERVER_AUTH_SECRET=auth\nSERVER_CONFIG_ENCRYPTION_KEY=config\nVIZZY_CLUSTER_SECRET=secret\nVITE_BASE_URL=https://example.org\nASSET_DIR=/data/library\nASSET_DIR_SECRET=hidden'
        );
        const file = dir + '/worker.env';
        expect(read(file)).toContain('ASSET_DIR=/data/library');
        expect(read(file)).not.toContain('SECRET');
        const { save } = await import('../src/deployment');
        save(file, read(file).replace('ASSET_DIR=/data/library', ''));
        await syncStorage(dir);
        expect(read(file)).toContain('ASSET_DIR=/data/library');
        expect(read(file)).not.toContain('SECRET');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});

test('deployment images, upgrade rehearsal and current operator guidance agree with the coordinator', () => {
    const source = (file: string) => read(import.meta.dir + '/../../../' + file);
    const version = String(installationVersion);
    expect(
        [...source('Dockerfile').matchAll(/LABEL io\.vizzy\.installation-version="(\d+)"/g)].map(
            (m) => m[1]
        )
    ).toEqual([version, version]);
    const probes = [
        ...source('tooling/testing/container-upgrade.sh').matchAll(
            /phase:"ready",version:(\d+)(?:,target:(\d+))?/g
        )
    ];
    expect(probes.length).toBeGreaterThanOrEqual(2);
    for (const [, current, target] of probes) {
        expect(current).toBe(version);
        if (target) expect(target).toBe(version);
    }
    expect(source('docs/OPERATIONS.md')).toContain('then `ready` at version ' + version + '.');
    expect(source('docs/WORK_REGISTER.md')).toContain(
        '[installation version ' + version + '](../packages/db/src/installation.ts)'
    );
});
