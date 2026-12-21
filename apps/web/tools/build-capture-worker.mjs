import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
const at = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const result = await Bun.build({
    entrypoints: [at('../src/workers/capture.ts')],
    outdir: at('../.output/capture-worker'),
    naming: 'worker.mjs',
    target: 'bun',
    tsconfig: at('../tsconfig.json'),
    external: ['playwright'],
    plugins: [
        {
            name: 'workspace-source',
            setup(build) {
                build.onResolve({ filter: /\.js\?raw$/ }, ({ path, resolveDir }) => ({
                    path: resolve(resolveDir, path.slice(0, -4)),
                    namespace: 'raw'
                }));
                build.onLoad({ filter: /.*/, namespace: 'raw' }, async ({ path }) => ({
                    contents: await Bun.file(path).text(),
                    loader: 'text'
                }));
            }
        }
    ]
});
if (!result.success) throw new AggregateError(result.logs, 'Capture worker build failed');
