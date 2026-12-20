import { test, expect } from 'bun:test';
import { fileURLToPath } from 'node:url';

function boot(overrides: Record<string, string>) {
    const processResult = Bun.spawnSync(
        [
            process.execPath,
            '--no-env-file',
            '-e',
            `import {env,bootHealth} from './src/index';
 console.log(JSON.stringify({endpoint:env.MAP_TILE_BASE_URL,timeout:env.MAP_TILE_TIMEOUT_MS,network:env.BOOT_NETWORK_CHECK_ENABLED,issues:bootHealth.issues}))`
        ],
        {
            cwd: fileURLToPath(new URL('../../../../packages/env/', import.meta.url)),
            env: {
                SERVER_DATABASE_URL: 'test',
                SERVER_AUTH_SECRET: 'test',
                SERVER_CONFIG_ENCRYPTION_KEY: 'test',
                ...overrides
            }
        }
    );
    expect(processResult.exitCode).toBe(0);
    return JSON.parse(processResult.stdout.toString());
}
test('blank map overrides preserve legacy sources and valid secrets survive bad timeouts', () => {
    const legacy = { MARTIN_BASE_URL: 'http://tiles.test', MARTIN_TILE_TIMEOUT_MS: '4200' };
    expect(boot({})).toEqual({ endpoint: '', timeout: 8000, network: 'false', issues: [] });
    expect(boot({ ...legacy, MAP_TILE_BASE_URL: ' ', MAP_TILE_TIMEOUT_MS: '' })).toMatchObject({
        endpoint: legacy.MARTIN_BASE_URL,
        timeout: 4200,
        issues: []
    });
    expect(
        boot({ ...legacy, MAP_TILE_BASE_URL: 'http://new.test', MAP_TILE_TIMEOUT_MS: '9100' })
    ).toMatchObject({ endpoint: 'http://new.test', timeout: 9100, issues: [] });
    expect(boot({ ...legacy, MAP_TILE_TIMEOUT_MS: 'invalid' })).toMatchObject({
        endpoint: legacy.MARTIN_BASE_URL,
        issues: ['Invalid MAP_TILE_TIMEOUT_MS. Check this setting.']
    });
});
