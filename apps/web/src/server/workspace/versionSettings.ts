import { isDeepStrictEqual as equal } from 'node:util';

import { workspaceSettings, type Settings } from '@repo/db/workspace-settings';
import type { ClientSession } from 'mongodb';

import { conflictValues, type ConflictItem } from '~/lib/mergeReview';

import type { MergeDeps } from './mergeIntoMain';

type Config = { version: number; value: Settings };
type Choices = Record<string, 'main' | 'branch'>;

/** Service contracts are atomic. Different services, schedules, bindings and library aliases are independent. */
export function mergeSettings(
    base: Settings | undefined,
    main: Settings,
    branch: Settings,
    choices: Choices = {}
) {
    const conflicts: ConflictItem[] = [];
    const choose = <T>(path: string, what: string, old: T, left: T, right: T): T => {
        if (equal(left, right) || equal(old, right)) return left;
        if (equal(old, left)) return right;
        const key = 'settings:' + path;
        if (!choices[key]) conflicts.push({ key, what, values: conflictValues(old, left, right) });
        return choices[key] === 'branch' ? right : left;
    };
    if (equal(main, branch)) return { value: main, conflicts };
    if (!base)
        return {
            value: choose<Settings | undefined>(
                'all',
                'Program settings have no recorded common base',
                undefined,
                main,
                branch
            )!,
            conflicts
        };
    const map = <T>(
        path: string,
        a: Record<string, T> = {},
        b: Record<string, T> = {},
        c: Record<string, T> = {}
    ) => {
        const entries = new Map<string, T>();
        for (const key of new Set([...Object.keys(a), ...Object.keys(b), ...Object.keys(c)])) {
            const get = (record: Record<string, T>) =>
                Object.hasOwn(record, key) ? record[key] : undefined;
            const value = choose(path + '/' + key, path + ' · ' + key, get(a), get(b), get(c));
            if (value !== undefined) entries.set(key, value);
        }
        return Object.fromEntries(entries);
    };
    const bound = (s: Settings) =>
        Object.fromEntries((s.boundTasks ?? []).map((name) => [name, true]));
    const services = map('Service', base.services, main.services, branch.services);
    const library = map('Media link', base.library, main.library, branch.library);
    const schedules = map('Schedule', base.schedules, main.schedules, branch.schedules);
    const boundTasks = Object.keys(
        map('Bound task', bound(base), bound(main), bound(branch))
    ).sort();
    const value = workspaceSettings.parse({
        sdk: choose('sdk', 'SDK', base.sdk, main.sdk, branch.sdk),
        schedules,
        ...(boundTasks.length ? { boundTasks } : {}),
        ...(Object.keys(services).length ? { services } : {}),
        ...(Object.keys(library).length ? { library } : {})
    });
    return { value, conflicts };
}

/** Both settings counters participate in the same review as the slide and Git tips. */
export async function settingsPlan(
    deps: MergeDeps,
    project: string,
    target: string,
    source: string,
    bases: Set<string>,
    choices: Choices = {}
) {
    const [left, right] = await Promise.all([
        deps.versions.configuration(project, target),
        deps.versions.configuration(project, source)
    ]);
    const [base] = bases.size === 1 ? await deps.versions.findByIds([...bases]) : [];
    const { value, conflicts } = mergeSettings(
        base?.projectId === project ? base.configuration?.value : undefined,
        left.value,
        right.value,
        choices
    );
    const changed = !equal(left.value, value);
    const candidate: Config = { value, version: left.version + Number(changed) };
    const stage = async (session: ClientSession, actor: string) => {
        const current = await deps.versions.configuration(project, target, session);
        const other = await deps.versions.configuration(project, source, session);
        if (!equal(current, left) || !equal(other, right)) return false;
        if (!changed) return true;
        return deps.versions.mergeSettings(session, project, target, left.version, value, actor);
    };
    return { left, right, candidate, changed, conflicts, stage };
}
