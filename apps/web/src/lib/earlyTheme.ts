/**
 * The signed-out theme the early script in `__root.tsx` reads before React loads. It reads only the
 * current browser record (`browserState`'s `theme`), in its current format. The script inlines
 * this function's source, so it must stay self-contained.
 */
export function storedSignedOutTheme(storage: Pick<Storage, 'getItem'>): string | null {
    const record = storage.getItem('vizzy:browser:theme');
    return record?.startsWith('v1:') ? record.slice(3) : null;
}
