import { ObjectId, type Db, type Document } from 'mongodb';

import { actorStorageState, saveVersion } from '../support/harness';
import { expect, test, type Page, type Request } from '../support/test';

test.use({ storageState: actorStorageState('user_admin') });

/** Whether this stack can build code: only with the isolated Linux runner (see mixed-slides). */
const runner = process.env.TEST_WORKSPACE_RUNNER === '1';

/** Raw stored rows, read from the stack's own database independently of gateway caches. */
function stored(db: Db, name: 'versions' | 'commits' | 'projects') {
    // oxlint-disable-next-line repo/no-direct-db-collection -- Playwright has no in-process gateway.
    return db.collection<Document>(name);
}

type EditorWindow = Window & {
    __EDITOR_STORE__?: {
        getState(): {
            slides: { id: string }[];
            renameSlide(id: string, name: string): void;
        };
    };
};

/** Renames a slide in this editor once its slide list has loaded, an unsaved slide change. */
async function renameSlide(page: Page, slide: string, name: string) {
    await page.waitForFunction(
        (id) =>
            !!(window as EditorWindow).__EDITOR_STORE__?.getState().slides.some((s) => s.id === id),
        slide
    );
    await page.evaluate(
        ([id, to]) => (window as EditorWindow).__EDITOR_STORE__!.getState().renameSlide(id!, to!),
        [slide, name]
    );
}

/** A new project: the editor on its first slide, and the workspace API beside it. */
async function newProject(page: Page, name: string, code = true) {
    await page.goto('/quarry/projects/new');
    await page.getByLabel('Name', { exact: true }).fill(name);
    await page.getByRole('combobox', { name: 'Display size' }).selectOption({ index: 1 });
    await page.getByRole('button', { name: 'Create project' }).click();
    await expect(page).toHaveURL(/\/quarry\/editor\/[0-9a-f]{24}\/[0-9a-f]{24}\//);
    const [project, commit, slide] = page.url().split('/editor/')[1]!.split(/[/?]/);
    await expect(page.getByText('Loading slide...')).toBeHidden();
    const api = '/api/projects/' + project + '/workspace/';
    const headers = { 'x-vizzy-workspace': '1' };
    const tree = async () => (await page.request.get(api + 'tree')).json();
    if (code) {
        const added = await page.request.post(api + 'initialize', {
            headers,
            data: { version: (await tree()).version }
        });
        expect(added.ok(), await added.text()).toBe(true);
    }
    const writeWelcome = async (text: string) => {
        const written = await page.request.put(api + 'files/elements/Welcome.tsx', {
            headers,
            data: { version: (await tree()).version, text }
        });
        expect(written.ok(), await written.text()).toBe(true);
    };
    return { project: project!, commit: commit!, slide: slide!, api, tree, writeWelcome };
}

test('one Save version saves the slides and the code together, as one version (VER-01, VER-07)', async ({
    page,
    harnessDatabase: db
}) => {
    test.setTimeout(90_000);
    const p = await newProject(page, 'Save version ' + Date.now());
    const before = await p.tree();
    // Unsaved code in the shared draft, and an unsaved slide change in this editor.
    await p.writeWelcome(
        "import { defineElement, h } from '@dsi-icl/vizzy-sdk';\nexport default defineElement(() => <h1>Ocean tides</h1>);\n"
    );
    expect((await p.tree()).dirty).toBe(true);
    await renameSlide(page, p.slide, 'Ocean tides');

    // The bar has one Save version; it says it saves both.
    await page.getByRole('button', { name: 'Save version', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Save version' });
    await expect(dialog).toContainText(
        'Saves everyone’s slides across all active formats, code and program settings together'
    );
    await dialog.getByLabel('What changed').fill('Tides title and code');
    await dialog.getByRole('button', { name: 'Save version' }).click();
    await expect(dialog).toBeHidden({ timeout: 20_000 });
    await expect(page.getByText('Saved as version 1')).toBeVisible();

    // The code is a Git commit on main named by the note, and the draft is clean.
    const after = await p.tree();
    expect(after.dirty).toBe(false);
    expect(after.commit).not.toBe(before.commit);
    const log: string[] = await (await page.request.get(p.api + 'history')).json();
    expect(log[0]).toBe(after.commit + ' Tides title and code');
    // The version holds both: the slides' snapshot and that commit.
    const version = await stored(db, 'versions').findOne(
        { projectId: p.project },
        { sort: { createdAt: -1 } }
    );
    expect(version).toMatchObject({
        branch: '',
        git: true,
        message: 'Tides title and code',
        sourceCommit: after.commit,
        // This stack runs server code only with the isolated Linux runner; elsewhere a
        // version's build waits until it can run.
        build: { status: runner ? 'passed' : 'pending' }
    });
    const snapshot = await stored(db, 'commits').findOne({
        _id: new ObjectId(version!.snapshots[0].commitId as string)
    });
    expect(snapshot).toMatchObject({ versionId: String(version!._id), isMutableHead: false });
    expect(snapshot!.content.slides[0].name).toBe('Ocean tides');
    // The working copy now sits on that version.
    const head = await stored(db, 'commits').findOne({ _id: new ObjectId(p.commit) });
    expect(String(head!.parentId)).toBe(String(snapshot!._id));

    // Saving again with nothing new says so and keeps the dialog open.
    await page.keyboard.press('ControlOrMeta+s');
    await dialog.getByRole('button', { name: 'Save version' }).click();
    await expect(dialog).toContainText('No changes since version 1.');
});

test('a version whose code didn’t build is saved and says so (VER-12)', async ({
    page,
    harnessDatabase: db
}) => {
    test.skip(!runner, 'Requires the isolated Linux runner, which builds code');
    test.setTimeout(120_000);
    const p = await newProject(page, 'Broken build ' + Date.now());
    await saveVersion(page);
    // Code that doesn't compile, saved from Source with ⌘S.
    await p.writeWelcome('export default defineElement(() => <h1>Unclosed</h1>;\n');
    await page.goto('/quarry/projects/' + p.project + '/source?file=elements/Welcome.tsx');
    await expect(page.locator('.cm-content')).toContainText('Unclosed');
    await saveVersion(page);
    await expect(page.getByText(/^Saved as version 2, but it didn’t build/)).toBeVisible();
    const failed = await stored(db, 'versions').findOne(
        { projectId: p.project },
        { sort: { createdAt: -1 } }
    );
    expect(failed!.build.status).toBe('failed');
    expect(failed!.build.error).not.toBe('');
});

test('Publish refuses a version that didn’t build, and says why (VER-12)', async ({
    page,
    harnessDatabase: db
}) => {
    test.setTimeout(120_000);
    // Slides only: this stack previews and publishes them without the Linux runner.
    const p = await newProject(page, 'Refused build ' + Date.now(), false);
    await renameSlide(page, p.slide, 'First');
    await saveVersion(page);
    await expect(page.getByText(/^Saved as version 1/)).toBeVisible();
    await renameSlide(page, p.slide, 'Second');
    await saveVersion(page);
    await expect(page.getByText(/^Saved as version 2/)).toBeVisible();
    // Version 2's build fails, as the runner records it (the test above covers that step).
    const error = 'elements/Welcome.tsx:2: Unexpected token';
    const second = await stored(db, 'versions').findOneAndUpdate(
        { projectId: p.project },
        { $set: { build: { status: 'failed', error } } },
        { sort: { createdAt: -1 } }
    );
    const failedCommit = second!.snapshots[0].commitId as string;

    // Publish lists it as not built and refuses it in words.
    await page.goto('/quarry/projects/' + p.project + '/versions');
    await page
        .getByRole('region', { name: 'Releases' })
        .getByRole('button', { name: 'Publish…', exact: true })
        .click();
    const chooser = page.getByRole('dialog', { name: /^Publish / });
    const broken = chooser.getByRole('radio', { name: /^Version 2 · didn’t build/ });
    await broken.check();
    const notice = chooser.getByRole('alert');
    await expect(notice).toContainText('Version 2 didn’t build');
    await expect(notice).toContainText(error);
    await expect(notice).toContainText(
        'It can’t be published. Publish an earlier version, or fix the code and save a new version.'
    );
    await expect(chooser.getByRole('button', { name: 'Preview…' })).toBeDisabled();

    // The server refuses it too: version 1's publish request, held back so nothing is
    // published yet, then sent naming version 2.
    const isPublish = (request: Request) =>
        request.method() === 'POST' &&
        request.url().includes('/_serverFn/') &&
        (request.postData() ?? '').includes('expectedPublished');
    await page.route('**/_serverFn/**', (route) =>
        isPublish(route.request()) ? route.abort() : route.fallback()
    );
    await chooser.getByRole('radio', { name: /^Version 1/ }).check();
    await chooser.getByRole('button', { name: 'Preview…' }).click();
    const reviewing = page.getByRole('dialog', { name: /· Preview of Version 1/ });
    const publishing = page.waitForRequest(isPublish);
    await reviewing.getByRole('button', { name: 'Publish', exact: true }).click({
        timeout: 30_000
    });
    const request = await publishing;
    const good = request.postData()!;
    const first = await stored(db, 'versions').findOne(
        { projectId: p.project },
        { sort: { createdAt: 1 } }
    );
    const version1 = first!.snapshots[0].commitId as string;
    expect(good).toContain(version1);
    const unpublished = async () =>
        (await stored(db, 'projects').findOne({ _id: new ObjectId(p.project) }))!.stages[0]
            .publishedCommitId ?? null;
    expect(await unpublished()).toBeNull();
    const replay = await page.request.post(request.url(), {
        headers: request.headers(),
        data: good.replaceAll(version1, failedCommit)
    });
    expect(await replay.text()).toMatch(
        /Version 2 didn(’|\\u2019)t build, so it can(’|\\u2019)t be published/
    );
    expect(await unpublished()).toBeNull();
});

test('Publish of a version with code, on a server that can’t run code, is refused and says why (VER-12)', async ({
    page,
    harnessDatabase: db
}) => {
    test.skip(runner, 'This stack builds code with the isolated Linux runner');
    test.setTimeout(120_000);
    const p = await newProject(page, 'Code on this server ' + Date.now());
    await renameSlide(page, p.slide, 'With code');
    await saveVersion(page);
    await expect(page.getByText(/^Saved as version 1/)).toBeVisible();
    const version = await stored(db, 'versions').findOne({ projectId: p.project });
    expect(version).toMatchObject({ sourceCommit: (await p.tree()).commit });
    expect(version!.build).toEqual({ status: 'pending' });

    // Publish offers saved versions only: the current slides are published by saving them.
    await page.goto('/quarry/projects/' + p.project + '/versions');
    await page
        .getByRole('region', { name: 'Releases' })
        .getByRole('button', { name: 'Publish…', exact: true })
        .click();
    const chooser = page.getByRole('dialog', { name: /^Publish / });
    await expect(chooser.getByRole('radio')).toHaveCount(1);
    await expect(chooser.getByRole('radio', { name: /^Version 1/ })).toBeChecked();
    await expect(chooser).not.toContainText('Current slides with the latest code');

    // Preview tries to build it, and says plainly why it can't be published here.
    await chooser.getByRole('button', { name: 'Preview…' }).click();
    const reviewing = page.getByRole('dialog', { name: /· Preview of Version 1/ });
    await expect(reviewing.getByRole('alert')).toHaveText(
        'This Vizzy server can’t run code, so it can’t build Version 1. A version with code is published only after its code builds. Nothing was published.',
        { timeout: 30_000 }
    );
    await expect(reviewing.getByRole('button', { name: 'Publish', exact: true })).toHaveCount(0);
    const unpublished = async () =>
        (await stored(db, 'projects').findOne({ _id: new ObjectId(p.project) }))!.stages[0]
            .publishedCommitId ?? null;
    expect(await unpublished()).toBeNull();

    // The server refuses it too: a slides-only project's publish request, held back, then sent
    // naming this project's version.
    const plain = await newProject(page, 'Slides only ' + Date.now(), false);
    await renameSlide(page, plain.slide, 'Plain');
    await saveVersion(page);
    await expect(page.getByText(/^Saved as version 1/)).toBeVisible();
    const isPublish = (request: Request) =>
        request.method() === 'POST' &&
        request.url().includes('/_serverFn/') &&
        (request.postData() ?? '').includes('expectedPublished');
    await page.route('**/_serverFn/**', (route) =>
        isPublish(route.request()) ? route.abort() : route.fallback()
    );
    await page.goto('/quarry/projects/' + plain.project + '/versions');
    await page
        .getByRole('region', { name: 'Releases' })
        .getByRole('button', { name: 'Publish…', exact: true })
        .click();
    await chooser.getByRole('button', { name: 'Preview…' }).click();
    const publishing = page.waitForRequest(isPublish);
    await page
        .getByRole('dialog', { name: /· Preview of Version 1/ })
        .getByRole('button', { name: 'Publish', exact: true })
        .click({ timeout: 30_000 });
    const request = await publishing;
    const plainVersion = await stored(db, 'versions').findOne({ projectId: plain.project });
    const good = request.postData()!;
    expect(good).toContain(plain.project);
    const replay = await page.request.post(request.url(), {
        headers: request.headers(),
        data: good
            .replaceAll(
                plainVersion!.snapshots[0].commitId as string,
                version!.snapshots[0].commitId
            )
            .replaceAll(plain.project, p.project)
    });
    expect(await replay.text()).toMatch(
        /Version 1 hasn(’|\\u2019)t built yet, so it can(’|\\u2019)t be published/
    );
    expect(await unpublished()).toBeNull();
});

test('a refused publish or withdrawal says why in the dialog that asked for it', async ({
    page,
    harnessDatabase: db
}) => {
    test.setTimeout(120_000);
    const p = await newProject(page, 'Refused in the dialog ' + Date.now(), false);
    await renameSlide(page, p.slide, 'First');
    await saveVersion(page);
    await expect(page.getByText(/^Saved as version 1/)).toBeVisible();
    const version = await stored(db, 'versions').findOne({ projectId: p.project });
    const project = { _id: new ObjectId(p.project) };
    const published = async () =>
        String((await stored(db, 'projects').findOne(project))!.stages[0].publishedCommitId ?? '');

    // Its build fails after Preview opened: Publish is refused, and the Preview says why.
    await page.goto('/quarry/projects/' + p.project + '/versions');
    const releases = page.getByRole('region', { name: 'Releases' });
    await releases.getByRole('button', { name: 'Publish…', exact: true }).click();
    const chooser = page.getByRole('dialog', { name: /^Publish / });
    await chooser.getByRole('button', { name: 'Preview…' }).click();
    const reviewing = page.getByRole('dialog', { name: /· Preview of Version 1/ });
    const publish = reviewing.getByRole('button', { name: 'Publish', exact: true });
    await expect(publish).toBeEnabled({ timeout: 30_000 });
    await stored(db, 'versions').updateOne(
        { _id: version!._id },
        { $set: { build: { status: 'failed', error: 'elements/Welcome.tsx:2: Unexpected token' } } }
    );
    await publish.click();
    await expect(reviewing.getByRole('alert')).toHaveText(
        'Version 1 didn’t build, so it can’t be published: elements/Welcome.tsx:2: Unexpected token Publish an earlier version, or fix the code and save a new version.'
    );
    expect(await published()).toBe('');

    // Once it builds, it is published.
    await stored(db, 'versions').updateOne(
        { _id: version!._id },
        { $set: { build: { status: 'passed' } } }
    );
    await publish.click();
    await expect(reviewing).toBeHidden();
    expect(await published()).toBe(version!.snapshots[0].commitId);

    // Undo is refused once the presentation is archived: the message that offered Undo says why,
    // and keeps saying it until it is closed.
    const toasts = page.locator('[data-sonner-toast]');
    const offered = toasts.filter({ hasText: 'Published to the Gallery' });
    await expect(offered).toBeVisible();
    await stored(db, 'projects').updateOne(project, {
        $set: { 'stages.0.archivedAt': Date.now() }
    });
    await offered.getByRole('button', { name: 'Undo' }).click();
    const refused = toasts.filter({ hasText: 'Couldn’t undo. Nothing changed.' });
    await expect(refused).toContainText('This presentation is archived, so it can’t be published.');
    // Away from the messages, which hold still while pointed at, and past their usual 4 s.
    await page.mouse.move(0, 0);
    await page.waitForTimeout(6_000);
    await expect(refused).toBeVisible();
    expect(await published()).toBe(version!.snapshots[0].commitId);
    await refused.getByRole('button', { name: 'Close toast' }).click();
    await expect(refused).toBeHidden();
    await stored(db, 'projects').updateOne(project, { $unset: { 'stages.0.archivedAt': '' } });

    // The presentation is archived after Withdraw was asked: it is refused, and says why.
    await releases.getByRole('button', { name: 'Publish…', exact: true }).click();
    await chooser.getByRole('button', { name: 'Withdraw from Gallery…' }).click();
    const withdrawing = page.getByRole('alertdialog', { name: /^Withdraw / });
    const withdraw = withdrawing.getByRole('button', { name: 'Withdraw', exact: true });
    await expect(withdraw).toBeEnabled();
    await stored(db, 'projects').updateOne(project, {
        $set: { 'stages.0.archivedAt': Date.now() }
    });
    await withdraw.click();
    await expect(withdrawing.getByRole('alert')).toHaveText(
        'This presentation is archived, so it can’t be published.'
    );
    expect(await published()).toBe(version!.snapshots[0].commitId);
});

test('publishing a web page saves a version and offers Undo only for a new publication', async ({
    page,
    harnessDatabase: db
}) => {
    test.setTimeout(120_000);
    const p = await newProject(page, 'Web page ' + Date.now(), false);
    const project = { _id: new ObjectId(p.project) };
    await stored(db, 'projects').updateOne(project, {
        $set: { customRenderUrl: 'https://example.org/display' }
    });
    const stage = async () => (await stored(db, 'projects').findOne(project))!.stages[0];

    await page.goto('/quarry/projects/' + p.project);
    const bar = page.getByRole('region', { name: 'Presentation' });
    const chooser = page.getByRole('dialog', { name: /^Publish / });
    await bar.getByRole('button', { name: 'Publish…', exact: true }).click();
    await expect(chooser).toContainText('Not in the Gallery yet');
    const publish = chooser.getByRole('button', { name: 'Publish', exact: true });

    // It stopped showing a web page after the dialog opened: refused before anything is saved,
    // and the dialog says why.
    await stored(db, 'projects').updateOne(project, { $unset: { customRenderUrl: '' } });
    await publish.click();
    await expect(chooser.getByRole('alert')).toHaveText(
        'This project doesn’t show a web page instead of slides.'
    );
    expect(await stored(db, 'versions').countDocuments({ projectId: p.project })).toBe(0);
    expect((await stage()).publishedCommitId ?? null).toBeNull();

    // Published: the page is saved as a version without code, as Save version would.
    await stored(db, 'projects').updateOne(project, {
        $set: { customRenderUrl: 'https://example.org/display' }
    });
    const [publication] = await Promise.all([
        page.waitForRequest(
            (request) =>
                request.method() === 'POST' &&
                request.url().includes('/_serverFn/') &&
                (request.postData() ?? '').includes(p.project) &&
                (request.postData() ?? '').includes('stageId'),
            { timeout: 15_000 }
        ),
        publish.click()
    ]);
    await expect(chooser).toBeHidden();
    const live = String((await stage()).publishedCommitId);
    const snapshot = await stored(db, 'commits').findOne({ _id: new ObjectId(live) });
    expect(snapshot).toMatchObject({ isMutableHead: false, versionId: expect.any(String) });
    const version = await stored(db, 'versions').findOne({
        _id: new ObjectId(snapshot!.versionId as string)
    });
    expect(version).toMatchObject({
        projectId: p.project,
        kind: 'save',
        sourceCommit: null,
        build: { status: 'passed' },
        snapshots: [{ stageId: (await stage()).id, commitId: live }]
    });

    const toasts = page.locator('[data-sonner-toast]');
    await toasts
        .filter({ hasText: 'Published to the Gallery' })
        .getByRole('button', { name: 'Undo' })
        .click();
    await expect(toasts.getByText('Withdrawn from the Gallery.', { exact: true })).toBeVisible();
    expect((await stage()).publishedCommitId ?? null).toBeNull();

    // A separate request wins after the impact check and before this browser's publish reaches the server.
    await bar.getByRole('button', { name: 'Publish…', exact: true }).click();
    await expect(chooser).toContainText('Not in the Gallery yet');
    await page.route(
        publication.url(),
        async (route) => {
            await route.fetch({ timeout: 10_000 });
            await route.continue();
        },
        { times: 1 }
    );
    await publish.click();
    await expect(chooser).toBeHidden();
    const noOp = toasts.filter({ hasText: 'Already published to the Gallery' });
    await expect(noOp).toBeVisible();
    await expect(noOp.getByRole('button', { name: 'Undo' })).toHaveCount(0);
    const current = String((await stage()).publishedCommitId);
    expect(current).toMatch(/^[a-f0-9]{24}$/);
    expect(current).not.toBe(live);
    expect(await stored(db, 'versions').countDocuments({ projectId: p.project })).toBe(2);
});
