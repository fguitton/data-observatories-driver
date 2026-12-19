import { describe, expect, test } from 'bun:test';

import {
    publishedMail,
    publishRequestMail,
    publishRequestRecipients
} from '../../src/lib/publishRequests';

describe('ask to publish', () => {
    test('goes to operators, administrators and trusted publishers only', () => {
        const people = [
            { email: 'admin@x.test', role: 'admin' },
            { email: 'operator@x.test', role: 'operator' },
            { email: 'trusted@x.test', role: 'user', trustedPublisher: true },
            { email: 'editor@x.test', role: 'user' },
            { email: 'banned@x.test', role: 'admin', banned: true },
            { email: 'asker@x.test', role: 'user', trustedPublisher: true }
        ];
        expect(publishRequestRecipients(people, 'asker@x.test')).toEqual([
            'admin@x.test',
            'operator@x.test',
            'trusted@x.test'
        ]);
    });

    test('names the person, the version and the format in plain text, and links to the request (rows 8, 25)', () => {
        const mail = publishRequestMail(
            {
                id: 'r1',
                projectId: 'p1',
                projectName: 'Tides <b>',
                stageId: 'wide',
                format: 'Wide (16 by 4 screens)',
                version: 'Version 3',
                from: { email: 'e@x.test', name: 'Demo editor' }
            },
            'http://localhost:3685'
        );
        expect(mail.subject).toBe('Demo editor asks you to publish Tides <b>');
        expect(mail.html).toContain('Version 3 of Tides &lt;b&gt; for Wide (16 by 4 screens)');
        expect(mail.text).toBe(
            'Demo editor (e@x.test) asks you to publish Version 3 of Tides <b> for Wide (16 by 4 screens).\n\n' +
                'Publishing puts it in the Gallery. Open the request to check and publish it:\n' +
                'http://localhost:3685/quarry/projects/p1/versions?publish=wide&request=r1\n'
        );
        expect(mail.text).not.toMatch(/[*×]/);
    });

    test('tells the person who asked once it is published (row 26)', () => {
        const mail = publishedMail(
            { projectId: 'p1', projectName: 'Tides', format: 'Wide (16 by 4 screens)' },
            { by: 'Amira', version: 'Version 3' },
            'http://localhost:3685'
        );
        expect(mail.subject).toBe('Tides is published');
        expect(mail.text).toBe(
            'Amira published Version 3 of Tides for Wide (16 by 4 screens), as you asked. It is in the Gallery now.\n\nhttp://localhost:3685/quarry/projects/p1/versions\n'
        );
    });
});
