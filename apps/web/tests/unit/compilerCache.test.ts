import { expect, test } from 'bun:test';

import { compilerInput, compilerCache } from '../../src/server/workspace/compilerCache';

test('same verified inputs share a compiler, including concurrent requests', async () => {
    const cache = compilerCache<{ code: string }>();
    let builds = 0;
    const compile = async () => ({ code: String(++builds) });
    const file = { path: 'elements/Counter.tsx', hash: 'aaa', size: 3 };
    const key = compilerInput('p', 'main', [file], { sdk: 1 });
    const results = await Promise.all(Array.from({ length: 64 }, () => cache(key, compile)));
    expect(builds).toBe(1);
    results[0].code = 'edited';
    expect(results[1].code).toBe('1');
    expect((await cache(key, compile)).code).toBe('1');
    for (const other of [
        compilerInput('p2', 'main', [file], { sdk: 1 }),
        compilerInput('p', 'experiment', [file], { sdk: 1 }),
        compilerInput('p', 'main', [{ ...file, hash: 'bbb' }], { sdk: 1 }),
        compilerInput('p', 'main', [{ ...file, path: 'elements/Other.tsx' }], { sdk: 1 }),
        compilerInput('p', 'main', [file], { sdk: 2 })
    ])
        await cache(other, compile);
    expect(builds).toBe(6);
});

test('failed, expired, evicted and oversized builds can be retried', async () => {
    const cache = compilerCache<string>(5);
    const failed = cache('a', async () => {
        throw Error('busy');
    });
    expect(await failed.catch((error: Error) => error.message)).toBe('busy');
    expect(await cache('a', async () => 'abc')).toBe('abc');
    await cache('b', async () => 'def');
    expect(await cache('a', async () => 'ghi')).toBe('ghi');
    await cache('big', async () => 'too big');
    expect(await cache('big', async () => 'ok')).toBe('ok');
    const expiring = compilerCache<string>(20, 0);
    await expiring('a', async () => 'abc');
    expect(await expiring('a', async () => 'xyz')).toBe('xyz');
});
