import { describe, expect, test } from 'bun:test';

import { notFound, redirect } from '@tanstack/react-router';

import { errorPage } from '../../src/components/DefaultCatchBoundary';
import {
    publicServerError,
    publicUploadError,
    SERVER_FAILURE,
    serverErrorReference,
    UPLOAD_FAILURE
} from '../../src/lib/serverErrors';

// A failure whose message and fields carry a path, a query and an id.
const internal = () =>
    Object.assign(
        new Error("E11000 duplicate key: vizzy.projects index _id dup key: { _id: '65f0c1' }"),
        { code: 11000, path: '/app/data/assets/65f0c1', errorResponse: { ns: 'vizzy.projects' } }
    );

describe('server failures reach the browser without internal detail (PLT-41)', () => {
    test('a library or database error becomes a generic message with a reference only', () => {
        const shown = publicServerError(internal(), 'a1b2c3d4') as Record<string, unknown>;
        expect(shown).toBeInstanceOf(Error);
        expect((shown as unknown as Error).message).toBe(SERVER_FAILURE);
        expect(Object.getOwnPropertyNames(shown).sort()).toEqual(['message', 'reference']);
        expect(serverErrorReference(shown)).toBe('a1b2c3d4');
        class TypedFailure extends Error {}
        expect((publicServerError(new TypedFailure('/srv/x'), 'a1b2c3d4') as Error).message).toBe(
            SERVER_FAILURE
        );
    });
    test('a message written for people keeps its text, and its status', () => {
        const forbidden = publicServerError(new Error('Forbidden'), 'a1b2c3d4') as Error;
        expect(forbidden.message).toBe('Forbidden');
        const unavailable = publicServerError(
            Object.assign(new Error('Busy'), { status: 503 }),
            'a1b2c3d4'
        );
        expect(unavailable).toMatchObject({ status: 503, reference: 'a1b2c3d4' });
    });
    test('redirects and not-found pass unchanged', () => {
        const to = redirect({ to: '/login' });
        expect(publicServerError(to, 'a1b2c3d4')).toBe(to);
        const missing = notFound();
        expect(publicServerError(missing, 'a1b2c3d4')).toBe(missing);
    });
    test('the error page shows the reference and never the message', () => {
        const page = errorPage(publicServerError(internal(), 'a1b2c3d4'));
        expect(page).toEqual({ kind: 'error', status: null, reference: 'a1b2c3d4' });
        expect(JSON.stringify(page)).not.toContain('/app/data');
        expect(errorPage(new Error('Forbidden')).kind).toBe('forbidden');
        expect(errorPage(internal()).reference).toBeNull();
    });
});

describe('upload failures reach the browser without internal detail', () => {
    test('a library or storage error becomes a plain message with the same 500 status', () => {
        const quiet = console.error;
        console.error = () => {};
        try {
            const shown = publicUploadError(internal());
            expect(shown).toEqual({ status_code: 500, body: UPLOAD_FAILURE });
            expect(JSON.stringify(shown)).not.toContain('vizzy.projects');
        } finally {
            console.error = quiet;
        }
    });
    test('a refusal with its own status and body passes unchanged', () => {
        expect(publicUploadError({ status_code: 401, body: 'Missing upload token' })).toBe(
            undefined
        );
        class Refusal extends Error {
            readonly status_code = 422;
            constructor(readonly body: string) {
                super(body);
            }
        }
        expect(publicUploadError(new Refusal('media-error:unsupported'))).toBe(undefined);
    });
});
