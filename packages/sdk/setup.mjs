// Standalone Bun installer. Copy this file with the version pins into a consuming project.
import { mkdir, chmod } from 'node:fs/promises';
import { join } from 'node:path';

const version = '0.8.1';
const revision = 'sdk-v' + version;
const files = [
    'build-preview.js',
    'compiler.js',
    'discovery.ts',
    'example/project/screen.tsx',
    'frame.html',
    'index.d.ts',
    'index.js',
    'playground.html',
    'playground.ts',
    'preview.js',
    'shell.js',
    'testing.d.ts',
    'testing.js',
    'vendor.ts',
    'vite.d.ts',
    'vite.js'
];
const folder = '.vizzy-sdk';
const source = Bun.env.VIZZY_SDK_SOURCE;
const hash = (value) => new Bun.CryptoHasher('sha256').update(JSON.stringify(value)).digest('hex');
async function download(url) {
    const response = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw Error('SDK download failed (' + response.status + ')');
    return response;
}
async function reader() {
    if (!source)
        return async (path) =>
            (
                await download(
                    'https://raw.githubusercontent.com/dsi-icl/vizzy-studio/' +
                        revision +
                        '/packages/sdk/' +
                        path
                )
            ).text();
    const bytes = /^https?:/.test(source)
        ? await (
              await download(new URL('/sdk/vizzy-sdk-' + version + '.tgz', source))
          ).arrayBuffer()
        : await Bun.file(source).arrayBuffer();
    const archive = await new Bun.Archive(bytes).files();
    return (path) => archive.get('package/' + path).text();
}
async function checked(read) {
    const { name, version, type, bin, exports } = JSON.parse(await read('package.json'));
    const manifest = { name, version, type, bin, exports };
    const controllerBuild =
        source &&
        hash(manifest) === 'eac31dd25574d508b40626be8b3f46089478ab1017e7bbfdd69e503ebdd4a6c3';
    const studioBuild =
        source &&
        hash(manifest) === 'b2d24c81fd8cf4b613a7ac945c77749f19bb8875a757eba067e16108580aac53';
    if (
        !controllerBuild &&
        !studioBuild &&
        hash(manifest) !== '3a92a462108b601025e1ffd9aa00fb19425820ef800669adbfd5c5ad498c2ff9'
    )
        throw Error('Unexpected SDK package definition');
    const entries = await Promise.all(
        (controllerBuild
            ? [...files, 'cli.ts', 'controller.js', 'controller.d.ts']
            : studioBuild
              ? [...files, 'cli.ts']
              : files
        ).map(async (path) => [path, (await read(path)).replaceAll('\r\n', '\n')])
    );
    const digest = hash(entries);
    const published = '873d609ef1f2f94a4b5dfd408cd26ae25b14d053beca0d121a739b9c2b508e33';
    // Explicit Studio archives carry the async mount and Vite reload fixes pending the next SDK release.
    // Default downloads and their cache must still match the published tag exactly.
    const studio = 'a0e6d9f555d5678dec841e8995fff1ee1a1f512493fa02dca4fea4418d74f535';
    if (
        controllerBuild
            ? digest !== '6a8d175d61f5d3ba21e9a0186edd1827f75b1357243e221f166655a04de0f0ad'
            : studioBuild
              ? digest !== 'b91b9330f0a3aa717d7c310c75e708fad4fe124fc1c67b9bd9d3c101b8ccd18b'
              : digest !== published && !(source && digest === studio)
    )
        throw Error('SDK content differs from the pinned build');
    return [...entries, ['package.json', JSON.stringify(manifest, null, 2)]];
}
const cached =
    !source && (await checked((path) => Bun.file(join(folder, path)).text()).catch(() => null));
if (!cached) {
    const entries = await checked(await reader());
    await mkdir(join(folder, 'example/project'), { recursive: true });
    for (const [path, text] of entries) await Bun.write(join(folder, path), text);
    for (const bin of entries
        .map(([path]) => path)
        .filter((path) => ['playground.ts', 'vendor.ts', 'cli.ts'].includes(path)))
        await chmod(join(folder, bin), 0o755);
}
console.log('Verified @dsi-icl/vizzy-sdk ' + version);
