import { CircleNotchIcon } from '@phosphor-icons/react';

import { useEditorStore } from '~/lib/editorStore';

import { ConnectionBanner } from './ConnectionBanner';
import { EditorSlate } from './EditorSlate';

export function MainBoard() {
    const loading = useEditorStore((s) => s.loading);
    return (
        <main className="relative flex h-full min-h-0 flex-col overflow-hidden bg-panel/20">
            <ConnectionBanner />
            <EditorSlate />
            {loading && (
                <div className="absolute inset-0 z-50 flex items-center justify-center bg-bg/60 backdrop-blur-sm">
                    <div className="flex items-center gap-3 rounded-lg bg-panel px-5 py-3 shadow-lg">
                        <CircleNotchIcon className="h-5 w-5 animate-spin text-text-2" />
                        <span className="text-sm font-medium text-text-2">Loading slide...</span>
                    </div>
                </div>
            )}
        </main>
    );
}
