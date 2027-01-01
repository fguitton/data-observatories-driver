import { isDeepStrictEqual } from 'node:util';

import '@tanstack/react-start/server-only';
import { env } from '@repo/env';
import type { ClientSession, Db } from 'mongodb';

import { type SecretEnvelope, encryptValue, decryptValue } from './configEnvelope';
import { db } from './index';
import { validMailSetting } from './mailSettings';
import { deriveRecovery, nextRing } from './recoveryKeys';
import { validInputSetting, validConfigVersion } from './workspaceInputs';
import type { Settings as WorkspaceSettings } from './workspaceSettings';

type ConfigDoc = {
    key: string;
    scope?: 'workspace' | 'recovery';
    projectId?: string;
    value?: unknown;
    encrypted?: boolean;
    secret?: SecretEnvelope;
    updatedAt: string;
    updatedBy: string;
    version: number;
};

function configCollection(database: Db = db) {
    // oxlint-disable-next-line repo/no-direct-db-collection -- This is the shared DB package.
    return database.collection<ConfigDoc>('config');
}

let recoveryIndex: Promise<string> | undefined;
export async function recoveryKeys(scope: string) {
    const rows = configCollection();
    const filter = { scope: 'recovery' as const, key: 'studio.recovery' };
    recoveryIndex ??= rows
        .createIndex(
            { scope: 1, key: 1 },
            {
                unique: true,
                partialFilterExpression: { scope: 'recovery' },
                name: 'studio_recovery'
            },
            {}
        )
        .catch((e) => {
            recoveryIndex = undefined;
            throw e;
        });
    await recoveryIndex;
    const secret = env.SERVER_CONFIG_ENCRYPTION_KEY;
    for (let attempt = 0; attempt < 4; attempt++) {
        const row = await rows.findOne(filter, { readConcern: { level: 'majority' } });
        if (row && (!row.encrypted || !row.secret)) throw Error('Invalid recovery configuration');
        const old = row ? (decryptValue(row.secret!, secret) as ReturnType<typeof nextRing>) : null;
        if (row && !old) throw Error('Invalid recovery key ring');
        const ring = nextRing(old, Date.now());
        if (old === ring) return deriveRecovery(ring, scope);
        try {
            const result = await rows.updateOne(
                { ...filter, version: row?.version ?? 0 },
                {
                    $set: {
                        encrypted: true,
                        secret: encryptValue(ring, secret),
                        updatedAt: new Date().toISOString(),
                        updatedBy: 'studio'
                    },
                    $inc: { version: 1 }
                },
                { upsert: !row, writeConcern: { w: 'majority' } }
            );
            if (result.matchedCount || result.upsertedCount) return deriveRecovery(ring, scope);
        } catch (e) {
            if ((e as { code?: number }).code !== 11000) throw e;
        }
    }
    throw Error('Could not initialise recovery');
}

// Workspace settings share the existing configuration collection but have their
// own namespace. The key index makes competing first writes mutually exclusive.
export type { WorkspaceSettings };
const workspaceFilter = (projectId: string) => ({
    scope: 'workspace' as const,
    projectId,
    key: 'workspace.' + projectId
});
export async function getWorkspaceSettings(projectId: string) {
    const row = await configCollection().findOne(workspaceFilter(projectId), {
        readConcern: { level: 'majority' }
    });
    return row ? { version: row.version, value: row.value as WorkspaceSettings } : null;
}
const indexes = new WeakMap<Db, Promise<string>>();
async function ensureWorkspaceIndex(database: Db) {
    let index = indexes.get(database);
    if (!index) {
        index = configCollection(database)
            .createIndex(
                { projectId: 1 },
                {
                    unique: true,
                    partialFilterExpression: { scope: 'workspace' },
                    name: 'workspace_config'
                },
                {}
            )
            .catch((error) => {
                indexes.delete(database);
                throw error;
            });
        indexes.set(database, index);
    }
    await index;
}

/** Commit the matching config and file removal under the same head/settings fences. */
export async function importWorkspaceSettings<T>(
    projectId: string,
    value: WorkspaceSettings,
    prepare: () => Promise<(session: ClientSession) => Promise<T>>,
    database: Db = db
): Promise<T | null> {
    const rows = configCollection(database);
    const filter = workspaceFilter(projectId);
    const before = await rows.findOne(filter, { readConcern: { level: 'majority' } });
    if (
        before &&
        (before.encrypted ||
            !Number.isSafeInteger(before.version) ||
            before.version < 1 ||
            !isDeepStrictEqual(before.value, value))
    )
        return null;
    await ensureWorkspaceIndex(database);
    const stage = await prepare();
    try {
        return await database.client.withSession((session) =>
            session.withTransaction(
                async () => {
                    if (before) {
                        const result = await rows.updateOne(
                            {
                                ...filter,
                                _id: before._id,
                                version: before.version,
                                value: before.value,
                                encrypted: { $ne: true }
                            },
                            { $inc: { version: 1 } },
                            { session }
                        );
                        if (!result.matchedCount) return null;
                    } else {
                        await rows.insertOne(
                            {
                                ...filter,
                                value,
                                version: 1,
                                updatedAt: new Date().toISOString(),
                                updatedBy: 'workspace-migration',
                                encrypted: false
                            },
                            { session }
                        );
                    }
                    return stage(session);
                },
                { readConcern: { level: 'snapshot' }, writeConcern: { w: 'majority' } }
            )
        );
    } catch (error) {
        if ((error as { code?: number }).code === 11000) return null;
        throw error;
    }
}

export async function saveWorkspaceSettings(
    projectId: string,
    value: WorkspaceSettings,
    version: number,
    updatedBy: string,
    session?: ClientSession
) {
    const rows = configCollection();
    await ensureWorkspaceIndex(db);
    const filter = workspaceFilter(projectId);
    try {
        const result = await rows.updateOne(
            { ...filter, version },
            {
                $set: { value, updatedBy, updatedAt: new Date().toISOString(), encrypted: false },
                $inc: { version: 1 }
            },
            {
                upsert: version === 0,
                ...(session ? { session } : { writeConcern: { w: 'majority' as const } })
            }
        );
        return !!(result.matchedCount || result.upsertedCount);
    } catch (error) {
        if ((error as { code?: number }).code === 11000) return false;
        throw error;
    }
}

export async function getConfigValue<T>(key: string): Promise<T | null> {
    if (key === 'studio.recovery') throw Error('Reserved config key');
    const configRecord = await configCollection().findOne({ key });
    if (!configRecord) return null;
    if (configRecord.encrypted && configRecord.secret)
        return decryptValue(configRecord.secret, env.SERVER_CONFIG_ENCRYPTION_KEY) as T;
    return (configRecord.value ?? null) as T | null;
}

export async function setConfigValue(
    input: {
        key: string;
        value: unknown;
        encrypted?: boolean;
        updatedBy: string;
    },
    session?: ClientSession
): Promise<void> {
    const now = new Date().toISOString();
    if (!validInputSetting(input.key, input.value) || !validMailSetting(input.key, input.value))
        throw Error('Invalid ' + input.key);
    if (input.key === 'studio.recovery') throw Error('Reserved config key');
    const prev = await configCollection().findOne({ key: input.key }, { session });
    if (!validConfigVersion(prev?.version) || !validConfigVersion((prev?.version ?? 0) + 1))
        throw Error('Invalid configuration version for ' + input.key);
    const version = (prev?.version ?? 0) + 1;

    if (input.encrypted) {
        const secret = encryptValue(input.value, env.SERVER_CONFIG_ENCRYPTION_KEY);
        await configCollection().updateOne(
            { key: input.key },
            {
                $set: {
                    key: input.key,
                    encrypted: true,
                    secret,
                    value: null,
                    updatedAt: now,
                    updatedBy: input.updatedBy,
                    version
                }
            },
            { upsert: true, session }
        );
        return;
    }

    await configCollection().updateOne(
        { key: input.key },
        {
            $set: {
                key: input.key,
                encrypted: false,
                value: input.value,
                updatedAt: now,
                updatedBy: input.updatedBy,
                version
            },
            $unset: {
                secret: ''
            }
        },
        { upsert: true, session }
    );
}

export async function listConfigEntries(): Promise<
    Array<{
        key: string;
        encrypted: boolean;
        value: unknown;
        isSet: boolean;
        updatedAt: string;
        updatedBy: string;
        version: number;
    }>
> {
    const config = await configCollection()
        .find({ scope: { $nin: ['workspace', 'recovery'] } })
        .sort({ key: 1 })
        .toArray();
    return config.map((configRecord) => ({
        key: configRecord.key,
        encrypted: !!configRecord.encrypted,
        value: configRecord.encrypted ? null : (configRecord.value ?? null),
        isSet: configRecord.encrypted
            ? !!configRecord.secret
            : configRecord.value !== undefined && configRecord.value !== null,
        updatedAt: configRecord.updatedAt,
        updatedBy: configRecord.updatedBy,
        version: configRecord.version
    }));
}

export type SmtpConfig = {
    host: string;
    port: number;
    secure: boolean;
    requireTLS: boolean;
    ignoreTLS: boolean;
    tlsRejectUnauthorized: boolean;
    tlsServername: string;
    connectionTimeoutMs: number;
    user: string;
    pass: string;
    from: string;
};

export async function getSmtpConfig(): Promise<SmtpConfig | null> {
    const [
        host,
        port,
        secure,
        requireTLS,
        ignoreTLS,
        tlsRejectUnauthorized,
        tlsServername,
        connectionTimeoutMs,
        user,
        pass,
        from
    ] = await Promise.all([
        getConfigValue<string>('smtp.host'),
        getConfigValue<number>('smtp.port'),
        getConfigValue<boolean>('smtp.secure'),
        getConfigValue<boolean>('smtp.requireTLS'),
        getConfigValue<boolean>('smtp.ignoreTLS'),
        getConfigValue<boolean>('smtp.tlsRejectUnauthorized'),
        getConfigValue<string>('smtp.tlsServername'),
        getConfigValue<number>('smtp.connectionTimeoutMs'),
        getConfigValue<string>('smtp.user'),
        getConfigValue<string>('smtp.pass'),
        getConfigValue<string>('smtp.from')
    ]);

    for (const [key, value] of Object.entries({
        host,
        port,
        secure,
        requireTLS,
        ignoreTLS,
        tlsRejectUnauthorized,
        tlsServername,
        connectionTimeoutMs,
        user,
        pass,
        from
    })) {
        if (value != null && !validMailSetting('smtp.' + key, value))
            throw Error('Invalid smtp.' + key);
    }
    if (!host || !port || !user || !pass || !from) {
        return null;
    }

    return {
        host,
        port,
        secure: !!secure,
        requireTLS: !!requireTLS,
        ignoreTLS: !!ignoreTLS,
        tlsRejectUnauthorized: tlsRejectUnauthorized ?? true,
        tlsServername: tlsServername ?? '',
        connectionTimeoutMs:
            typeof connectionTimeoutMs === 'number' && Number.isFinite(connectionTimeoutMs)
                ? connectionTimeoutMs
                : 10000,
        user,
        pass,
        from
    };
}
