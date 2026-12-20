import { parseEnvironment } from '@repo/env';
import type { Db } from 'mongodb';

import { decryptValue } from '../configEnvelope';
import { validMailSetting } from '../mailSettings';
import { destinationId, destinationKey } from '../storageDestination';
import { workspaceSettings } from '../workspaceSettings';

export interface UpgradeRuntime {
    acknowledgeSignage?: boolean;
    key?: string;
    settings: Record<string, string | undefined>;
    namespace: (settings: Record<string, string | undefined>) => string | undefined;
}

/** Inspect the intended gateway configuration without initializing storage or writing secrets. */
export async function inspectConfiguration(db: Db, failures: string[], runtime?: UpgradeRuntime) {
    if (runtime) failures.push(...parseEnvironment(runtime.settings).bootHealth.issues);
    const warnings: string[] = [];
    const unverified: string[] = [];
    const seen = new Set<string>();
    const values = new Map<string, unknown>();
    let encrypted = 0,
        checked = 0;
    for await (const row of db.collection('config').find({})) {
        const key = row.key;
        if (typeof key !== 'string' || !key) {
            failures.push('Configuration record missing key');
            continue;
        }
        if (row.scope === 'workspace' || key.startsWith('workspace.')) {
            if (
                row.scope !== 'workspace' ||
                typeof row.projectId !== 'string' ||
                key !== 'workspace.' + row.projectId ||
                row.encrypted ||
                !Number.isSafeInteger(row.version) ||
                row.version < 1 ||
                !workspaceSettings.safeParse(row.value).success
            )
                failures.push('Invalid workspace settings ' + key);
        }
        if (seen.has(key)) failures.push('Duplicate configuration key ' + key);
        seen.add(key);
        if (key === destinationKey && row._id.toString() !== destinationKey)
            failures.push('Invalid storage destination identity');
        if ((key === 'storage.s3' || key === 'studio.recovery') && row.encrypted !== true)
            failures.push('Expected encrypted ' + key);
        if (row.encrypted) {
            encrypted++;
            if (
                !row.secret ||
                row.secret.alg !== 'aes-256-gcm' ||
                !['tag', 'iv', 'ciphertext'].every(
                    (f) => typeof row.secret[f] === 'string' && row.secret[f]
                )
            ) {
                failures.push('Invalid encrypted configuration ' + key);
                continue;
            }
            if (!runtime?.key) continue;
            try {
                values.set(key, decryptValue(row.secret, runtime.key));
                checked++;
            } catch {
                failures.push('Cannot decrypt configuration ' + key);
            }
        } else values.set(key, row.value);
    }
    if (encrypted && !runtime?.key)
        unverified.push(
            'Supply the original SERVER_CONFIG_ENCRYPTION_KEY to verify encrypted settings'
        );
    const smtp = ['smtp.host', 'smtp.port', 'smtp.user', 'smtp.pass', 'smtp.from'];
    if ([...seen].some((k) => k.startsWith('smtp.')) || seen.has('bootstrap.completedAt')) {
        for (const k of smtp) if (!seen.has(k)) failures.push('Missing or invalid ' + k);
    }
    for (const [key, value] of values) {
        if (!validMailSetting(key, value)) failures.push('Missing or invalid ' + key);
        const max =
            key === 'auth.tokenMaxDays'
                ? 365
                : /^execution\.(backend|request|reserve|preview)$/.test(key)
                  ? 16
                  : 0;
        if (
            max &&
            (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max)
        )
            failures.push('Invalid ' + key);
    }
    const stored = values.get(destinationKey);
    if (
        seen.has(destinationKey) &&
        stored !== 'local' &&
        !(typeof stored === 'string' && /^s3:[0-9a-f]{64}$/.test(stored))
    )
        failures.push('Invalid storage.destination');
    let storage = 'unverified';
    if (!runtime) unverified.push('Check the resolved gateway storage environment before starting');
    else {
        const mode = runtime.settings.VIZZY_STORAGE_CONFIG;
        if (mode && mode !== 'local' && mode !== 'collection')
            failures.push('Unknown VIZZY_STORAGE_CONFIG');
        if (mode === 'collection' && !seen.has('storage.s3'))
            failures.push('Missing managed storage.s3');
        try {
            const target = runtime.namespace(runtime.settings);
            storage = target ? 'shared' : 'local';
            if (mode === 'local' && target)
                failures.push('Local mode conflicts with shared storage');
            if (stored !== undefined && stored !== destinationId(target))
                failures.push('Storage destination differs from the installation');
            if (values.has('storage.s3')) {
                const managed = runtime.namespace(
                    values.get('storage.s3') as Record<string, string>
                );
                if (!managed || managed !== target)
                    failures.push(
                        'Managed storage.s3 differs from the resolved gateway environment'
                    );
            }
        } catch {
            failures.push('Invalid or incomplete S3 settings');
        }
    }
    if (!seen.has(destinationKey))
        warnings.push(
            'No destination recorded. Verify original storage and backup inventory before first start.'
        );
    for await (const head of db
        .collection('workspaceHeads')
        .find({ 'files.path': 'vizzy.json' }, { projection: { _id: 1 } }))
        warnings.push(
            'Review legacy vizzy.json in workspace ' + String(head._id) + ' before building.'
        );
    return { storage, encrypted, checked, warnings, unverified };
}
