import { readFileSync } from 'node:fs';

import babel from '@rolldown/plugin-babel';
import tailwindcss from '@tailwindcss/vite';
import { devtools } from '@tanstack/devtools-vite';
import { tanstackStart } from '@tanstack/react-start/plugin/vite';
import viteReact, { reactCompilerPreset } from '@vitejs/plugin-react';
import { nitro } from 'nitro/vite';
import { defineConfig, loadEnv, type Plugin } from 'vite';
import mkcert from 'vite-plugin-mkcert';

import { development } from './plugins/development';
import { lanHttp } from './plugins/lanHttp';
import { nitroAssetRoutesPlugin } from './plugins/nitroAssetRoutes.ts';
import { sdkArchive } from './plugins/sdkArchive';
import { thirdPartyNoticesPlugin } from './plugins/thirdPartyNotices.ts';
import { ttfPlugin } from './plugins/ttf.ts';
import { resolveBuildMetadata } from './tools/buildMetadata.ts';
import { packageOcr } from './tools/packageOcr.ts';

const shouldEnableSourceMaps = ['1', 'true', 'yes', 'on'].includes(
    String(process.env.BUILD_SOURCEMAPS ?? '').toLowerCase()
);

// Studio listens beyond this machine only over HTTPS, or through bun run dev:lan, which chooses
// plain HTTP on purpose. This stops an accidental --host from exposing a development server.
const loopback = [undefined, 'localhost', '127.0.0.1', '::1'];
function networkNeedsHttps(): Plugin {
    return {
        name: 'network-needs-https',
        configResolved({ server, preview }) {
            for (const [name, side] of [
                ['dev', server],
                ['preview', preview]
            ] as const)
                if (
                    !loopback.includes(side.host as string | undefined) &&
                    !side.https &&
                    !process.env.VIZZY_DEV_LAN
                )
                    throw Error(
                        'The ' +
                            name +
                            ' server listens beyond this machine only over HTTPS or through bun run dev:lan.'
                    );
        }
    };
}

export default defineConfig(({ mode }) => {
    const env = loadEnv(mode, process.cwd(), '');
    // Keep local container access confined to the explicitly selected development build.
    const lanBuild = mode === 'lan-built' && process.env.VIZZY_DEV_LAN === '1';
    const isHttps = env.VITE_HTTPS === 'true';
    const buildMetadata = resolveBuildMetadata(env);

    return {
        define: {
            __APP_COMMIT_SHA__: JSON.stringify(buildMetadata.commitSha),
            __APP_BUILD_TIMESTAMP__: JSON.stringify(buildMetadata.timestamp)
        },
        build: {
            sourcemap: shouldEnableSourceMaps,
            rolldownOptions: {
                // Keep Playwright out of bundled server chunks. It is a runtime-only dependency
                // for the screenshot endpoint and may reference deep optional modules.
                external: ['playwright', 'playwright-core', 'chromium-bidi']
            }
        },
        resolve: {
            tsconfigPaths: true
        },
        // The language worker is outside the normal entry scan. Discovering
        // TypeScript later forces a full reload on every connected wall screen.
        optimizeDeps: { include: ['typescript-editor'] },
        server: {
            host: '127.0.0.1',
            // Managed development stores runtime data here, outside the source tree.
            watch: { ignored: ['**/.data/**'] },
            port: 3670,
            // Hosts of VIZZY_DEV_ORIGINS, which bun run dev:local and dev:lan check and pass on.
            allowedHosts: [
                'localhost',
                '127.0.0.1',
                ...(process.env.VIZZY_DEV_ORIGINS ?? '')
                    .split(',')
                    .filter((o) => o.trim())
                    .map((o) => new URL(o.trim()).hostname)
            ],
            // Set by bun run dev:lan:https: a self-signed certificate for this machine's addresses.
            https: process.env.VIZZY_DEV_TLS
                ? {
                      key: readFileSync(process.env.VIZZY_DEV_TLS + '/key.pem'),
                      cert: readFileSync(process.env.VIZZY_DEV_TLS + '/cert.pem')
                  }
                : undefined
        },
        css: {
            transformer: 'lightningcss',
            lightningcss: {
                cssModules: true
            }
        },
        plugins: [
            networkNeedsHttps(),
            lanHttp(),
            development(env, lanBuild),
            nitroAssetRoutesPlugin(),
            isHttps
                ? mkcert({
                      keyFileName: 'vizzy-studio-dev-key.pem',
                      certFileName: 'vizzy-studio-dev-cert.pem'
                  })
                : undefined,
            sdkArchive(),
            ttfPlugin(),
            thirdPartyNoticesPlugin(),
            devtools({
                // Avoid runtime console serialization loops in complex React/Nitro error paths.
                // Keeps devtools available while disabling the console-pipe injection.
                consolePiping: { enabled: false }
            }),
            tanstackStart(),
            // https://tanstack.com/start/latest/docs/framework/react/guide/hosting
            nitro({
                ...(lanBuild && { output: { dir: '.output/lan' } }),
                serverDir: './src/addons',
                hooks: {
                    compiled: ({ options }) => packageOcr(options.output.serverDir, process.cwd())
                },
                features: { websocket: true }
            }),
            viteReact(),
            // https://github.com/vitejs/vite-plugin-react/blob/main/packages/plugin-react/README.md#react-compiler
            babel({
                presets: [
                    reactCompilerPreset({
                        target: '19'
                    })
                ]
            }),
            tailwindcss()
        ]
    };
});
