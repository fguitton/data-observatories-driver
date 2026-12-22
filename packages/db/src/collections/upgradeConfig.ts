import { parseEnvironment } from '@repo/env';
import type { Db } from 'mongodb';
import { z } from 'zod';

import { decryptValue } from '../configEnvelope';
import { validMailSetting } from '../mailSettings';
import { validateRing } from '../recoveryKeys';
import { FIRST_ADMIN_EMAIL_KEY } from '../signIn';
import { destinationId, destinationKey } from '../storageDestination';
import { validInputSetting, validConfigVersion } from '../workspaceInputs';
import { workspaceSettings } from '../workspaceSettings';

export interface UpgradeRuntime {
    acknowledgeSignage?: boolean;
    reclaimGit?: (db: Db, renew: () => Promise<void>) => Promise<void>;
    checkLocalLibrary?: (db: Db, pin: boolean, apply?: boolean) => Promise<void>;
    checkLocalTiles?: (db: Db) => Promise<void>;
    checkIdentity?: (
        db: Db,
        mode: 'preflight' | 'prepare' | 'activate' | 'verify'
    ) => Promise<void>;
    checkStorage?: (adopt: boolean) => Promise<void>;
    importMedia?: (
        db: Db,
        apply: boolean,
        check: () => Promise<void>
    ) => Promise<Record<string, number>>;
    legacyMedia?: (
        input: { video: boolean; name: string },
        apply: boolean
    ) => Promise<boolean | string>;
    verifyWorkspace?: (
        db: Db,
        project: string,
        sources: string[],
        pins: { source: string; artifact: string; pack?: string; configVersion?: number }[]
    ) => Promise<void>;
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
        if (
            key === 'studio.recovery' &&
            (row.scope !== 'recovery' || !Number.isSafeInteger(row.version) || row.version < 1)
        )
            failures.push('Invalid studio.recovery scope or version');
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
        if (!validConfigVersion(row.version))
            failures.push('Invalid configuration version for ' + key);
        if (row.encrypted !== undefined && typeof row.encrypted !== 'boolean')
            failures.push('Invalid encryption flag for ' + key);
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
    if (values.has('studio.recovery')) {
        try {
            validateRing(values.get('studio.recovery') as Parameters<typeof validateRing>[0]);
        } catch {
            failures.push('Invalid studio.recovery key ring');
        }
    }
    // A verified bootstrap can finish before Better Auth creates the first account.
    // Keep the claimed address eligible across restarts, never reopen setup on a restore.
    // Match Better Auth's expiry check without clearing bans or changing accounts.
    const available = (user: Record<string, unknown>) =>
        !user.banned ||
        (!!user.banExpires && new Date(user.banExpires as string | number).getTime() < Date.now());
    let hasAdmin = false,
        admin = false;
    for await (const account of db
        .collection('user')
        .find({ role: 'admin' }, { projection: { email: 1, banned: 1, banExpires: 1 } })) {
        hasAdmin = true;
        if (available(account) && z.email().safeParse(account.email).success) {
            admin = true;
            break;
        }
    }
    if (hasAdmin && !admin)
        failures.push(
            'No usable administrator. Restore a sign-in address and check account suspensions before startup.'
        );
    const completed = values.get('bootstrap.completedAt');
    if (seen.has('bootstrap.completedAt') && !completed)
        failures.push(
            'Invalid bootstrap.completedAt. Restore the original bootstrap configuration.'
        );
    if (completed && !hasAdmin) {
        const claim = values.get(FIRST_ADMIN_EMAIL_KEY);
        const verified = values.get('bootstrap.smtpVerifiedAt');
        const account = await db
            .collection('user')
            .findOne({}, { projection: { email: 1, banned: 1, banExpires: 1 } });
        const pending =
            typeof claim === 'string' &&
            z.email().safeParse(claim).success &&
            typeof verified === 'string' &&
            Number.isFinite(Date.parse(verified)) &&
            (!account ||
                (account.email === claim.toLowerCase() &&
                    available(account) &&
                    !(await db
                        .collection('user')
                        .findOne({ _id: { $ne: account._id } }, { projection: { _id: 1 } }))));
        if (!pending)
            failures.push(
                'Completed bootstrap without an administrator or verified first-admin claim. Restore the original administrator and configuration before startup.'
            );
    }
    const smtp = ['smtp.host', 'smtp.port', 'smtp.user', 'smtp.pass', 'smtp.from'];
    if ([...seen].some((k) => k.startsWith('smtp.')) || seen.has('bootstrap.completedAt')) {
        for (const k of smtp) if (!seen.has(k)) failures.push('Missing or invalid ' + k);
    }
    if (
        runtime?.verifyWorkspace &&
        !seen.has('bootstrap.completedAt') &&
        !admin &&
        (await db.collection('projects').findOne({}, { projection: { _id: 1 } }))
    )
        failures.push(
            'Existing projects without completed bootstrap or administrator. Restore configuration before startup.'
        );
    if (await db.collection('user').findOne({}, { projection: { _id: 1 } })) {
        if (!smtp.every((k) => values.has(k)) || (!values.get('bootstrap.completedAt') && !admin))
            failures.push(
                'Existing users without complete bootstrap or SMTP settings. Restore configuration before startup.'
            );
    }
    for (const [key, value] of values) {
        if (!validInputSetting(key, value)) failures.push('Invalid ' + key);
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
    const importMedia = storage === 'shared' && !seen.has(destinationKey);
    if (
        importMedia &&
        !runtime?.importMedia &&
        (await db.collection('assets').findOne({}, { projection: { _id: 1 } }))
    )
        failures.push('Cannot verify legacy assets without the gateway storage importer');
    return { storage, importMedia, encrypted, checked, warnings, unverified };
}
