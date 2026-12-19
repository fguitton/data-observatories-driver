import { hasPermission, type Account } from '@repo/db/permissions';

/**
 * *Ask to publish* (decision 40): an editor who may not publish asks the people who may —
 * operators, administrators and trusted publishers — with a link that opens the request.
 * The request changes nothing; one of them publishes.
 */

export type PublishRequest = {
    /** The stored request, which the email links to so the Publish sheet shows it (row 8). */
    id: string;
    projectId: string;
    projectName: string;
    stageId: string;
    /** The format, named for a person: "Wide (16 by 4 screens)", never "16 × 4". */
    format: string;
    version: string | null;
    from: { email: string; name?: string | null };
};

export type PublishRequestPerson = Account & {
    email: string;
    name?: string | null;
    banned?: boolean | null;
};

/** Everyone who may publish, except the person asking and accounts that are banned. */
export function publishRequestRecipients(people: PublishRequestPerson[], from: string): string[] {
    return people
        .filter((p) => !p.banned && p.email !== from && hasPermission(p, 'project.publish'))
        .map((p) => p.email);
}

/** "Wide (16 by 4 screens)": a format as people name it in mail, never "16 × 4" (row 25). */
export function formatName(stage: { name: string; layout: { columns: number; rows: number } }) {
    const { columns, rows } = stage.layout;
    return (
        stage.name +
        (columns * rows === 1 ? ' (1 screen)' : ' (' + columns + ' by ' + rows + ' screens)')
    );
}

const escape = (text: string) =>
    text.replace(
        /[&<>"']/g,
        (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!
    );

/** Versions with the Publish sheet open on the request: the version chosen and who asked. */
export function publishRequestLink(request: Pick<PublishRequest, 'id' | 'projectId' | 'stageId'>) {
    return (
        '/quarry/projects/' +
        encodeURIComponent(request.projectId) +
        '/versions?' +
        new URLSearchParams({ publish: request.stageId, request: request.id }).toString()
    );
}

/** The request email, in HTML and in plain text without markup (row 25). */
export function publishRequestMail(request: PublishRequest, origin: string) {
    const who = request.from.name?.trim() || request.from.email;
    const what = (request.version ? request.version + ' of ' : '') + request.projectName;
    const link = new URL(publishRequestLink(request), origin).href;
    return {
        subject: `${who} asks you to publish ${request.projectName}`,
        text:
            `${who} (${request.from.email}) asks you to publish ${what} ` +
            `for ${request.format}.\n\n` +
            `Publishing puts it in the Gallery. Open the request to check and publish it:\n${link}\n`,
        html:
            `<p>${escape(who)} (${escape(request.from.email)}) asks you to publish ` +
            `${escape(what)} for ${escape(request.format)}.</p>` +
            `<p>Publishing puts it in the Gallery. <a href="${escape(link)}">Open the request</a> ` +
            `to check and publish it.</p>`
    };
}

/** Tells the person who asked that their request was published (row 26). */
export function publishedMail(
    request: Pick<PublishRequest, 'projectName' | 'format' | 'projectId'>,
    published: { by: string; version: string | null },
    origin: string
) {
    const what = (published.version ? published.version + ' of ' : '') + request.projectName;
    const link = new URL(
        '/quarry/projects/' + encodeURIComponent(request.projectId) + '/versions',
        origin
    ).href;
    return {
        subject: `${request.projectName} is published`,
        text:
            `${published.by} published ${what} for ${request.format}, as you asked. ` +
            `It is in the Gallery now.\n\n${link}\n`,
        html:
            `<p>${escape(published.by)} published ${escape(what)} for ` +
            `${escape(request.format)}, as you asked. It is in the Gallery now.</p>` +
            `<p><a href="${escape(link)}">Open its versions</a></p>`
    };
}
