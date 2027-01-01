import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

interface SeedManifest {
    baseUrl: string;
    actors: Record<string, { email: string; role: string; cookieHeader: string }>;
}

function readManifest(): SeedManifest {
    const filePath = resolve(process.cwd(), 'apps/web/tests/.fixtures/seed-manifest.json');
    const content = readFileSync(filePath, 'utf8');
    return JSON.parse(content) as SeedManifest;
}

describe('test harness smoke', () => {
    test('the seeded gateway reports fresh cluster and storage readiness', async () => {
        const response = await fetch(`${readManifest().baseUrl}/api/ready`);
        expect(response.status).toBe(200);
        expect(response.headers.get('cache-control')).toContain('no-store');
        expect(await response.json()).toMatchObject({ status: 'ready' });
    });

    test('the running gateway reports its build metadata', async () => {
        const response = await fetch(`${readManifest().baseUrl}/api/version`);
        expect(response.status).toBe(200);
        const info = (await response.json()) as { name: string; builtAt: string; commit: string };
        expect(info.name).toBe('Vizzy Studio');
        expect(Number.isFinite(Date.parse(info.builtAt))).toBe(true);
        expect(info.commit).toMatch(/^(unknown|[0-9a-f]{7,8})$/);
    });

    for (const actor of ['user_admin', 'user_operator', 'user_editor', 'user_viewer']) {
        test(`the seeded ${actor} session resolves to the expected account and platform role`, async () => {
            const { baseUrl, actors } = readManifest();
            const { email, role, cookieHeader } = actors[actor]!;
            const response = await fetch(`${baseUrl}/api/auth/get-session`, {
                headers: { cookie: cookieHeader }
            });
            expect(response.status).toBe(200);
            const session = (await response.json()) as { user: { email: string; role: string } };
            expect(session?.user?.email).toBe(email);
            expect(session?.user?.role).toBe(role);
        });
    }

    test('seed manifest exists with expected actors', () => {
        const manifest = readManifest();
        expect(typeof manifest.baseUrl).toBe('string');
        expect(Boolean(manifest.actors.user_admin?.cookieHeader)).toBe(true);
        expect(Boolean(manifest.actors.user_editor?.cookieHeader)).toBe(true);
        expect(Boolean(manifest.actors.user_viewer?.cookieHeader)).toBe(true);
    });

    test('public CSP endpoint responds', async () => {
        const manifest = readManifest();
        const response = await fetch(`${manifest.baseUrl}/api/report-csp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ 'csp-report': { 'document-uri': manifest.baseUrl } })
        });
        expect(response.status).toBe(204);
    });

    test('public CSP ingestion bounds oversized bodies without destabilizing the endpoint', async () => {
        const manifest = readManifest();
        const oversizedBody = JSON.stringify({
            'csp-report': { sample: 'x'.repeat(70 * 1024) }
        });
        const response = await fetch(`${manifest.baseUrl}/api/report-csp`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: oversizedBody
        });
        expect(response.status).toBe(204);
        expect(await response.text()).toBe('');
    });

    test('TUS creation rejects unauthenticated work before accepting upload bytes', async () => {
        const manifest = readManifest();
        const response = await fetch(`${manifest.baseUrl}/api/uploads`, {
            method: 'POST',
            headers: {
                'Tus-Resumable': '1.0.0',
                'Upload-Length': '1',
                'Upload-Metadata': 'filename aGFybmVzcy50eHQ='
            }
        });
        expect(response.status).toBe(401);
        expect(await response.text()).toContain('Missing upload token');
    });
});
