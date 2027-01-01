/// <reference types="bun" />
// Offline, logical Vizzy export. All application writers must be stopped.
import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, writeFile, open } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';

import type { AssetDocument } from '@repo/db/documents';
import { AwsClient } from 'aws4fetch';
import { XMLParser } from 'fast-xml-parser';
import { SyntaxValidator } from 'fast-xml-validator';
import { BSON, MongoClient, type Db, type Document } from 'mongodb';

import { auditExpiryPlan, EXPIRY_INDEX } from '../../../packages/db/src/auditExpiry';
import { decryptValue, encryptValue } from '../../../packages/db/src/configEnvelope';
import {
    installationVersion,
    storageMarkerKey,
    tilePools
} from '../../../packages/db/src/installation';
import {
    destinationKey,
    destinationId,
    verifyDestination
} from '../../../packages/db/src/storageDestination';
import { videoKey, assetKey, tileKey, createObjectStore } from '../src/lib/assetStorage';
import { verifyIndexedMedia } from '../src/server/mediaManifest';
import { inventoryAsset, validMediaLength, webpHeaderWidth } from '../src/server/storageIntegrity';
import { decodePackIndex } from '../src/server/workspace/packIndex';
import { releaseObjects } from '../src/server/workspace/releaseObjects';

type Env = Record<string, string | undefined>;
type Entry = {
    kind: 'collection' | 'object';
    name: string;
    hash: string;
    metadata?: string;
    count?: number;
};
const file = (dir: string, i: number) => join(dir, String(i) + '.bin');
async function checksum(source: AsyncIterable<Uint8Array>) {
    const hash = createHash('sha256');
    for await (const part of source) hash.update(part);
    return hash.digest('hex');
}
async function inventory(env: Env) {
    const store = createObjectStore(env);
    if (!store) throw Error('Supply shared S3 settings');
    const signer = new AwsClient({
        service: 's3',
        region: env.VIZZY_S3_REGION || 'us-east-1',
        accessKeyId: env.VIZZY_S3_ACCESS_KEY!,
        secretAccessKey: env.VIZZY_S3_SECRET_KEY!
    });
    const keys = new Map<string, string>();
    const parser = new XMLParser({
        parseTagValue: false,
        trimValues: false,
        processEntities: true,
        isArray: (name) => name === 'Contents'
    });
    const seen = new Set<string>();
    let token = '';
    do {
        if (seen.has(token)) throw Error('Repeated S3 page');
        seen.add(token);
        const url = new URL(store.namespace);
        url.searchParams.set('list-type', '2');
        if (token) url.searchParams.set('continuation-token', token);
        const result = await signer.fetch(url.href, { redirect: 'error' });
        if (!result.ok) throw Error('Cannot list bucket ' + result.status);
        const xml = await result.text();
        if (xml.includes('<!DOCTYPE')) throw Error('Invalid bucket list');
        try {
            SyntaxValidator.validate(xml);
        } catch {
            throw Error('Invalid bucket list');
        }
        const page = parser.parse(xml).ListBucketResult;
        if (!['true', 'false'].includes(page?.IsTruncated)) throw Error('Incomplete bucket list');
        for (const row of page.Contents ?? []) {
            if (!row.Key || !row.ETag || keys.has(row.Key)) throw Error('Invalid S3 entry');
            keys.set(row.Key, JSON.stringify([row.ETag, row.Size, row.LastModified]));
        }
        token = page.IsTruncated === 'true' ? page.NextContinuationToken : '';
        if (page.IsTruncated === 'true' && !token) throw Error('Missing S3 page');
    } while (token);
    return { store, keys };
}
async function* body(stream: NonNullable<Response['body']>) {
    const reader = stream.getReader();
    try {
        while (true) {
            const { value, done } = await reader.read();
            if (done) break;
            yield value;
        }
    } finally {
        await reader.cancel();
        reader.releaseLock();
    }
}
const collections = async (db: Db) =>
    (await db.listCollections({}, { nameOnly: false }).toArray()).filter(
        (c) => !c.name.startsWith('system.')
    );
export async function backup(db: Db, env: Env, dir: string) {
    const target = createObjectStore(env);
    if (!target) throw Error('Supply shared S3 settings');
    await verifyDestination(db, target.namespace, false);
    const { store, keys } = await inventory(env);
    await mkdir(dir, { mode: 0o700 });
    const entries: Entry[] = [];
    const session = db.client.startSession({ snapshot: true });
    try {
        for (const c of await collections(db)) {
            if (c.type !== 'collection' || c.options?.capped || c.options?.timeseries)
                throw Error('Unsupported collection ' + c.name);
            // oxlint-disable-next-line repo/no-direct-db-collection -- Offline archive must enumerate the supplied database, independent of the active gateway.
            const collection = db.collection(c.name);
            const indexes = (await collection.listIndexes().toArray())
                .filter((idx) => idx.name !== '_id_')
                .map((original) => {
                    const index = { ...original };
                    delete index.v;
                    delete index.ns;
                    return index;
                });
            if (indexes.some((i) => i.key._fts))
                throw Error('Explicit text index restore required');
            const metadata = Buffer.from(
                BSON.serialize({ indexes, options: c.options ?? {} })
            ).toString('base64');
            const path = file(dir, entries.length);
            let count = 0;
            async function* docs() {
                for await (const doc of collection.find({}, { session, raw: true })) {
                    if (!Buffer.isBuffer(doc)) throw Error('Expected BSON');
                    count++;
                    yield doc;
                }
            }
            await pipeline(docs(), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
            entries.push({
                kind: 'collection',
                name: c.name,
                metadata,
                count,
                hash: await checksum(createReadStream(path))
            });
        }
    } finally {
        await session.endSession();
    }
    for (const [name, tag] of keys) {
        const response = await store.read(name);
        // Filer GET and ListObjects may quote or compute multipart ETags differently.
        if (response.headers.get('content-length') !== JSON.parse(tag)[1])
            throw Error('Object length changed during backup');
        const path = file(dir, entries.length);
        await pipeline(body(response.body!), createWriteStream(path, { flags: 'wx', mode: 0o600 }));
        entries.push({ kind: 'object', name, hash: await checksum(createReadStream(path)) });
    }
    const after = (await inventory(env)).keys;
    if (after.size !== keys.size || [...keys].some(([k, v]) => after.get(k) !== v))
        throw Error('Bucket changed during backup');
    const destination = destinationId(store.namespace);
    const installation = await coverage(dir, entries, destination);
    const manifest = JSON.stringify({ format: 2, destination, installation, entries });
    const hash = createHash('sha256').update(manifest).digest('hex');
    await writeFile(join(dir, 'manifest.json'), manifest, { flag: 'wx', mode: 0o600 });
    return hash;
}
async function* documents(path: string, promoteValues = false) {
    const handle = await open(path, 'r');
    try {
        const size = (await handle.stat()).size;
        let offset = 0;
        while (offset < size) {
            const length = Buffer.alloc(4);
            if ((await handle.read(length, 0, 4, offset)).bytesRead !== 4)
                throw Error('Truncated record');
            const n = length.readInt32LE();
            if (n < 5 || n > 16777216 || offset + n > size) throw Error('Invalid BSON length');
            const bytes = Buffer.alloc(n);
            let pos = 0;
            while (pos < n) {
                const r = await handle.read(bytes, pos, n - pos, offset + pos);
                if (!r.bytesRead) throw Error('Short read');
                pos += r.bytesRead;
            }
            offset += n;
            yield BSON.deserialize(bytes, { promoteValues });
        }
    } finally {
        await handle.close();
    }
}

// Old archives may contain the retired main index. Never recreate a TTL
// on audit records, even briefly. Reject custom policies before target writes.
function collectionMetadata(entry: Entry, restoring: boolean) {
    const data = BSON.deserialize(Buffer.from(entry.metadata!, 'base64'));
    if (entry.name === 'audits') {
        const plan = auditExpiryPlan(data.indexes);
        if (plan.failures.length) throw Error(plan.failures.join(' '));
        if (data.options?.expireAfterSeconds !== undefined)
            throw Error('Unexpected audit collection expiry');
        if (plan.retire) {
            if (!restoring) throw Error('Retire the legacy audit expiry index before backup');
            data.indexes = data.indexes.filter(
                (index: { name: string }) => index.name !== EXPIRY_INDEX
            );
        }
    }
    return data;
}

// Inspect the BSON snapshot itself. A stable listing and a matching checksum do not
// establish that the bucket belongs to this database or contains all referenced files.
async function coverage(
    dir: string,
    entries: Entry[],
    expected?: string,
    version?: number,
    restoring = false
) {
    const objects = new Map<string, number>();
    for (const [i, e] of entries.entries()) if (e.kind === 'object') objects.set(e.name, i);
    function requireKey(key: string) {
        const i = objects.get(key);
        if (i === undefined) throw Error('Archive missing ' + key);
        return file(dir, i);
    }
    async function size(key: string) {
        return objects.has(key) ? Bun.file(requireKey(key)).size : null;
    }
    async function checkFile(
        key: string,
        expectedBytes?: number,
        tile = false,
        alias?: { key: string; width: number }
    ) {
        if (
            !objects.has(key) &&
            alias &&
            webpHeaderWidth(
                Buffer.from(await Bun.file(requireKey(alias.key)).slice(0, 30).arrayBuffer())
            ) === alias.width
        )
            return;
        const path = requireKey(key);
        if (!validMediaLength(Bun.file(path).size, expectedBytes, tile))
            throw Error('Invalid archive media length ' + key);
    }
    function object(project: string, hash: string) {
        const key = 'workspaces/' + project + '/objects/' + hash;
        const path = requireKey(key);
        if (entries[objects.get(key)!]!.hash !== hash)
            throw Error('Archive workspace hash mismatch ' + key);
        return path;
    }
    async function gitPack(project: string, key: string) {
        const manifest = decodePackIndex(await readFile(object(project, key)));
        for (const segment of manifest?.segments ?? [])
            for (const hash of segment.parts) object(project, hash);
    }
    const pending = new Map<string, string>();
    const jobs = entries.findIndex((e) => e.kind === 'collection' && e.name === 'jobs');
    if (jobs >= 0)
        for await (const job of documents(file(dir, jobs), true)) {
            if (job.type !== 'process_video_asset' || !['queued', 'running'].includes(job.status))
                continue;
            const p = job.payload;
            if (!p?.pooled || !p.uploadId || !p.sourceFilename)
                throw Error('Missing pooled video input');
            await checkFile(videoKey(p.sourceFilename));
            pending.set(p.uploadId + '.mp4', p.sourceFilename);
        }
    const commits = entries.findIndex((e) => e.kind === 'collection' && e.name === 'commits');
    const referenced = async (url: string) => {
        if (commits >= 0)
            for await (const doc of documents(file(dir, commits), true))
                if (
                    doc.content?.slides?.some((s: Document) =>
                        s.layers?.some(
                            (layer: Document) =>
                                layer.url === url || layer.url === '/api/assets/' + url
                        )
                    )
                )
                    return true;
        return false;
    };
    let destination: string | undefined,
        installation = 0;
    for (const [i, entry] of entries.entries()) {
        if (entry.kind === 'collection' && entry.name === 'audits')
            collectionMetadata(entry, restoring);
        if (
            entry.kind !== 'collection' ||
            ![
                'config',
                'assets',
                'workspaceHeads',
                'workspaceReleases',
                'vizzyInstallation',
                'jobs'
            ].includes(entry.name)
        )
            continue;
        for await (const doc of documents(file(dir, i), true)) {
            switch (entry.name) {
                case 'config':
                    if (doc.key === destinationKey) {
                        if (
                            destination ||
                            doc._id !== destinationKey ||
                            !/^s3:[0-9a-f]{64}$/.test(doc.value)
                        )
                            throw Error('Invalid archive storage destination');
                        destination = doc.value;
                    }
                    break;
                case 'vizzyInstallation':
                    if (doc._id === 'studio') {
                        if (
                            doc.phase !== 'ready' ||
                            !Number.isSafeInteger(doc.version) ||
                            doc.version < 1 ||
                            doc.version > installationVersion ||
                            doc.target !== doc.version
                        )
                            throw Error('Archive requires a ready compatible installation');
                        installation = doc.version;
                        if (
                            installation >= 7 &&
                            (typeof doc.storageIdentity !== 'string' ||
                                (await readFile(requireKey(storageMarkerKey), 'utf8')) !==
                                    doc.storageIdentity)
                        )
                            throw Error('Archive library identity mismatch');
                    }
                    break;
                case 'jobs':
                    if (
                        ['process_image_asset', 'process_image_tiles'].includes(doc.type) &&
                        ['queued', 'running'].includes(doc.status) &&
                        doc.payload?.sourceFilename
                    )
                        await checkFile(assetKey(doc.payload.sourceFilename));
                    break;
                case 'assets': {
                    await inventoryAsset(
                        doc as AssetDocument,
                        { size },
                        checkFile,
                        pending,
                        referenced
                    );
                    if (doc.mediaIndex)
                        await verifyIndexedMedia(
                            doc as AssetDocument,
                            await readFile(object(String(doc.projectId), doc.mediaIndex.index)),
                            async (key) => Bun.file(requireKey(key)).stream()
                        );
                    break;
                }
                case 'workspaceHeads': {
                    if (doc._id.endsWith('#refs')) break;
                    const project = doc._id.split(':')[0];
                    if (doc.pack) await gitPack(project, doc.pack);
                    for (const item of doc.files) object(project, item.hash);
                    break;
                }
                case 'workspaceReleases': {
                    if (doc.pack) await gitPack(doc.project, doc.pack);
                    const bundle = JSON.parse(
                        await readFile(object(doc.project, doc.artifact), 'utf8')
                    );
                    for (const hash of releaseObjects(bundle)) object(doc.project, hash);
                    break;
                }
            }
        }
    }
    if (
        (expected !== undefined && destination !== expected) ||
        (version !== undefined && installation !== version)
    )
        throw Error('Archive storage or installation identity mismatch');
    if (expected !== undefined && !installation) throw Error('Archive missing installation record');
    return installation;
}

export function checkArchiveCoverage(
    entries: Entry[],
    plan: {
        raw?: { file: string };
        files: [string, number][];
        pyramid?: { sourceId: string; levels: { columns: number; rows: number }[] };
    }
) {
    const keys = new Set(entries.filter((e) => e.kind === 'object').map((e) => e.name));
    function requireKey(key: string) {
        if (!keys.has(key)) throw Error('Archive missing ' + key);
    }
    if (plan.raw) requireKey(videoKey(plan.raw.file));
    for (const [file] of plan.files) requireKey(assetKey(file));
    const pyramid = plan.pyramid;
    pyramid?.levels.forEach(({ columns, rows }, z) => {
        for (let x = 0; x < columns; x++)
            for (let y = 0; y < rows; y++)
                requireKey(tileKey({ sourceId: pyramid.sourceId, z, x, y }));
    });
}
export async function verifyArchive(dir: string, expected: string) {
    const raw = await readFile(join(dir, 'manifest.json'));
    if (createHash('sha256').update(raw).digest('hex') !== expected)
        throw Error('Manifest checksum mismatch');
    const archive = JSON.parse(raw.toString());
    if (![1, 2].includes(archive.format) || !Array.isArray(archive.entries))
        throw Error('Invalid archive');
    const entries: Entry[] = archive.entries;
    for (const [i, e] of entries.entries()) {
        if (
            !['collection', 'object'].includes(e.kind) ||
            (await checksum(createReadStream(file(dir, i)))) !== e.hash
        )
            throw Error('Invalid archive file ' + i);
    }
    if (
        archive.format === 2 &&
        (typeof archive.destination !== 'string' || !Number.isSafeInteger(archive.installation))
    )
        throw Error('Incomplete archive identity');
    await coverage(dir, entries, archive.destination, archive.installation, true);
    return entries;
}
// Shared workers claim by storage namespace, including completed jobs used for re-encoding.
// Preserve the independently configured tile pool and never redirect a machine-local input.
function restoreJob(doc: Document, source: string | undefined, target: string, env: Env) {
    const pending = doc.status === 'queued' || doc.status === 'running';
    if (doc.type === 'process_image_tiles') {
        if (!pending) return;
        if (!tilePools(env).has(doc.nodeId)) {
            const targetPool = env.IMAGE_DEEP_ZOOM_NODE_ID?.trim();
            if (!targetPool)
                throw Error(
                    'Missing restored tile worker pool. Set IMAGE_DEEP_ZOOM_NODE_ID or declare the retained pool in IMAGE_DEEP_ZOOM_POOL_IDS.'
                );
            doc.nodeId = targetPool;
        }
    } else if (
        ['process_video_asset', 'process_image_asset', 'recognize_image_text'].includes(doc.type)
    ) {
        if (
            !source ||
            doc.nodeId !== source ||
            (doc.type === 'process_video_asset' && !doc.payload?.pooled) ||
            doc.payload?.sourcePath ||
            doc.payload?.outputPath ||
            doc.payload?.previewPath
        ) {
            if (pending)
                throw Error(
                    'Cannot restore media job outside the source storage pool. Drain it before backup.'
                );
            return;
        }
        doc.nodeId = target;
    } else return;
    if (doc.status === 'running') {
        doc.status = 'queued';
        doc.runAfter = new Date(0);
        doc.attempts = Math.max(0, Number(doc.attempts ?? 1) - 1);
        for (const field of [
            'leaseOwner',
            'leaseUntil',
            'startedAt',
            'lastHeartbeatAt',
            'lastProgressAt'
        ])
            delete doc[field];
    }
}

export async function restore(db: Db, env: Env, dir: string, expected: string) {
    const entries = await verifyArchive(dir, expected);
    const config = entries.findIndex((e) => e.kind === 'collection' && e.name === 'config');
    let sourcePool: string | undefined;
    if (config >= 0)
        for await (const item of documents(file(dir, config))) {
            if (item.key === destinationKey) sourcePool = item.value.replace(/^s3:/, 'media:');
            if (item.encrypted) decryptValue(item.secret, env.SERVER_CONFIG_ENCRYPTION_KEY ?? '');
        }
    const { store, keys } = await inventory(env);
    if (keys.size || (await collections(db)).length) throw Error('Restore requires empty targets');
    const targetPool = destinationId(store.namespace).replace(/^s3:/, 'media:');
    // Validate before the first write, even if jobs precede config in the archive.
    const jobs = entries.findIndex((e) => e.kind === 'collection' && e.name === 'jobs');
    if (jobs >= 0)
        for await (const doc of documents(file(dir, jobs)))
            restoreJob(doc, sourcePool, targetPool, env);
    for (const [i, e] of entries.entries()) {
        if (e.kind !== 'object') continue;
        await store.file(e.name, file(dir, i), undefined, true);
        if ((await checksum(body((await store.read(e.name)).body!))) !== e.hash)
            throw Error('Object verification failed');
    }
    for (const [i, e] of entries.entries()) {
        if (e.kind !== 'collection') continue;
        const { options, indexes } = collectionMetadata(e, true);
        const collection = await db.createCollection(e.name, options);
        const batch: Document[] = [];
        for await (const doc of documents(file(dir, i))) {
            if (e.name === 'config' && doc.key === destinationKey)
                doc.value = destinationId(store.namespace);
            if (e.name === 'config' && doc.key === 'storage.s3') {
                const target = Object.fromEntries(
                    [
                        'VIZZY_S3_ENDPOINT',
                        'VIZZY_S3_BUCKET',
                        'VIZZY_S3_ACCESS_KEY',
                        'VIZZY_S3_SECRET_KEY',
                        'VIZZY_S3_REGION'
                    ].map((k) => [k, env[k]])
                );
                doc.secret = encryptValue(target, env.SERVER_CONFIG_ENCRYPTION_KEY ?? '');
            }
            if (e.name === 'vizzyInstallation' && doc._id === 'studio') delete doc.storageScan;
            if (e.name === 'jobs') restoreJob(doc, sourcePool, targetPool, env);
            batch.push(doc);
            if (batch.length >= 50)
                await collection.insertMany(batch.splice(0), { writeConcern: { w: 'majority' } });
        }
        if (batch.length) await collection.insertMany(batch, { writeConcern: { w: 'majority' } });
        if ((await collection.countDocuments()) !== e.count)
            throw Error('Collection count mismatch');
        if (indexes.length) await collection.createIndexes(indexes);
    }
    if (sourcePool) await verifyDestination(db, store.namespace, false);
    return entries.length;
}
if (import.meta.main) {
    const [action, path, digest] = process.argv.slice(2);
    const uri = process.env.SERVER_DATABASE_URL;
    if (
        !uri ||
        !path ||
        !['backup', 'restore'].includes(action) ||
        process.env.VIZZY_WRITERS_STOPPED !== 'yes'
    )
        throw Error(
            'Stop writers, set VIZZY_WRITERS_STOPPED=yes and pass backup DIRECTORY or restore DIRECTORY DIGEST'
        );
    const client = await MongoClient.connect(uri);
    try {
        const db = client.db();
        if (['admin', 'config', 'local', 'test'].includes(db.databaseName))
            throw Error('Specify a dedicated Vizzy database');
        console.log(
            action,
            action === 'backup'
                ? await backup(db, process.env, path)
                : await restore(db, process.env, path, digest)
        );
    } finally {
        await client.close();
    }
}
