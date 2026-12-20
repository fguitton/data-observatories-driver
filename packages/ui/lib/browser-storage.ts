// Each record carries its format version. A record in any other version belongs to another
// client and is neither read nor overwritten.
const prefix = 'vizzy:browser:';
// Only migrate recognised, non-account state. Never adopt another person's raw theme.
const migrations = [(value: string) => value];
const version = 'v' + migrations.length + ':';
function decode(record: string) {
    const tag = /^v(0|[1-9]\d*):/.exec(record);
    if (!tag || Number(tag[1]) > migrations.length) return null;
    let value = record.slice(tag[0].length);
    for (let n = Number(tag[1]); n < migrations.length; n++) value = migrations[n]!(value);
    return value;
}
export function browserStorage(
    kind: 'localStorage' | 'sessionStorage',
    access: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = () => window[kind]
) {
    const legacy = (key: string) =>
        kind === 'localStorage'
            ? key === 'vizzy-upload-device'
            : key === 'vizzy_gallery_enrolled_url' || key === 'vizzy.editor.history';
    function write(key: string, value: string | null) {
        try {
            const storage = access();
            const record = storage.getItem(prefix + key);
            if (record !== null && decode(record) === null) return;
            if (value === null) {
                if (legacy(key)) storage.removeItem(key);
                storage.removeItem(prefix + key);
            } else storage.setItem(prefix + key, version + value);
        } catch {
            /* Storage can be disabled or full. */
        }
    }
    return {
        getItem(key: string) {
            try {
                const storage = access();
                const record = storage.getItem(prefix + key);
                const raw = record === null && legacy(key) ? storage.getItem(key) : null;
                const value =
                    record !== null ? decode(record) : raw === null ? null : decode('v0:' + raw);
                if (value !== null && record !== version + value) write(key, value);
                return value;
            } catch {
                return null;
            }
        },
        setItem: write,
        removeItem: (key: string) => write(key, null)
    };
}
/**
 * What this browser keeps for itself: device choices, open files and the signed-out theme. A
 * person's preferences live on their account instead (decision 105).
 */
export const browserState = browserStorage('localStorage');
export const tabState = browserStorage('sessionStorage');
