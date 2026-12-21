// The CLI uses native TS7. Its browser language service is provided separately and
// loaded only in a worker, without running the project or accessing a host filesystem.
import ts from 'typescript-editor';
import dom from 'typescript-editor/lib/lib.dom.d.ts?raw';
import es5 from 'typescript-editor/lib/lib.es5.d.ts?raw';
import collection from 'typescript-editor/lib/lib.es2015.collection.d.ts?raw';
import core from 'typescript-editor/lib/lib.es2015.core.d.ts?raw';
import iterable from 'typescript-editor/lib/lib.es2015.iterable.d.ts?raw';
import promise from 'typescript-editor/lib/lib.es2015.promise.d.ts?raw';
import symbol from 'typescript-editor/lib/lib.es2015.symbol.d.ts?raw';

import sdk from '../../../../packages/sdk/index.d.ts?raw';

export type Hint = {
    id: number;
    kind: 'complete' | 'hover' | 'check';
    path: string;
    text: string;
    pos: number;
};
export type Reply = {
    id: number;
    text?: string;
    from?: number;
    to?: number;
    issues?: Array<{
        from: number;
        to: number;
        message: string;
        fix?: { title: string; from: number; to: number; insert: string };
    }>;
    options?: Array<{ label: string; type: string; detail?: string }>;
};
const lib = '/lib.d.ts';
const files = new Map<string, string>([
    [lib, [es5, core, collection, promise, symbol, iterable, dom].join('\n')],
    ['/node_modules/@dsi-icl/vizzy-sdk/index.d.ts', sdk]
]);
let version = 0;
const host: ts.LanguageServiceHost = {
    getCompilationSettings: () => ({
        target: ts.ScriptTarget.ES2022,
        module: ts.ModuleKind.ESNext,
        moduleResolution: ts.ModuleResolutionKind.Bundler,
        jsx: ts.JsxEmit.React,
        jsxFactory: 'h',
        allowJs: true,
        strict: true,
        skipLibCheck: true
    }),
    getCurrentDirectory: () => '/',
    getDefaultLibFileName: () => lib,
    getScriptFileNames: () => [...files.keys()],
    getScriptVersion: (file) => (file.startsWith('/project/') ? String(version) : '0'),
    getScriptSnapshot: (file) => {
        const text = files.get(file);
        return text === undefined ? undefined : ts.ScriptSnapshot.fromString(text);
    },
    readFile: (file) => files.get(file),
    fileExists: (file) => files.has(file)
};
const service = ts.createLanguageService(host);
function query({ id, kind, path, text, pos }: Hint): Reply {
    const file = '/project/' + path;
    if (files.get(file) !== text) {
        files.set(file, text);
        version++;
    }
    if (kind === 'check') {
        const syntax = service.getSyntacticDiagnostics(file);
        // Only the open buffer and SDK are in this worker. Never flag unresolved
        // sibling imports, implicit types or JSX assumptions as a build failure.
        const checks = syntax.length
            ? syntax
            : service
                  .getSemanticDiagnostics(file)
                  .filter((d) =>
                      [2322, 2339, 2345, 2551, 2554, 2367, 18047, 18048].includes(d.code)
                  );
        const issues = checks.slice(0, 30).map((d, i) => {
            const from = d.start ?? 0,
                to = from + (d.length ?? 0);
            const issue: NonNullable<Reply['issues']>[number] = {
                from,
                to,
                message: 'TS' + d.code + ' · ' + ts.flattenDiagnosticMessageText(d.messageText, ' ')
            };
            if (i < 4)
                try {
                    const fix = service
                        .getCodeFixesAtPosition(file, from, to, [d.code], {}, {})
                        .find(
                            (f) =>
                                !f.commands?.length &&
                                f.changes.length === 1 &&
                                f.changes[0].fileName === file &&
                                !f.changes[0].isNewFile &&
                                f.changes[0].textChanges.length === 1
                        );
                    const change = fix?.changes[0].textChanges[0];
                    if (fix && change)
                        issue.fix = {
                            title: fix.description,
                            from: change.span.start,
                            to: change.span.start + change.span.length,
                            insert: change.newText
                        };
                } catch {
                    /* Diagnostics still work when there is no safe file-local fix. */
                }
            return issue;
        });
        return { id, issues };
    }
    if (kind === 'hover') {
        const result = service.getQuickInfoAtPosition(file, pos);
        if (!result) return { id };
        return {
            id,
            from: result.textSpan.start,
            to: result.textSpan.start + result.textSpan.length,
            text: [
                ts.displayPartsToString(result.displayParts),
                ts.displayPartsToString(result.documentation)
            ]
                .filter(Boolean)
                .join('\n\n')
                .slice(0, 2000)
        };
    }
    const result = service.getCompletionsAtPosition(file, pos, {
        includeCompletionsForModuleExports: false,
        includeCompletionsWithInsertText: false
    });
    const prefix =
        text
            .slice(0, pos)
            .match(/[\w$]*$/)?.[0]
            .toLowerCase() ?? '';
    const options = result?.entries
        .filter((e) => e.name.toLowerCase().startsWith(prefix))
        .slice(0, 160)
        .map((e) => ({
            label: e.name,
            type:
                e.kind === 'const'
                    ? 'constant'
                    : e.kind === 'var' || e.kind === 'let'
                      ? 'variable'
                      : e.kind,
            detail: e.kind
        }));
    return { id, options };
}
self.onmessage = ({ data }: { data: Hint }) => {
    try {
        self.postMessage(query(data));
    } catch {
        self.postMessage({ id: data.id });
    }
};
