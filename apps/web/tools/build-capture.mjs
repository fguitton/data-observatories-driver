import { copyFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

import tailwindcss from '@tailwindcss/vite';
import { build } from 'vite';
const at = (relative) => fileURLToPath(new URL(relative, import.meta.url));
const outDir = at('../.output/capture');
await build({
    configFile: false,
    root: at('../src/capture'),
    publicDir: false,
    resolve: { tsconfigPaths: true },
    plugins: [tailwindcss()],
    build: { outDir, emptyOutDir: true, sourcemap: false, reportCompressedSize: false }
});
await copyFile(at('../public/workspace-host.html'), at('../.output/capture/workspace-host.html'));
