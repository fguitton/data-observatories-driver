// Each record carries its format version. Only the current version is read; a record in any
// other version belongs to another client and is neither read nor overwritten.
const prefix = 'vizzy:browser:';
const version = 'v1:';
const decode = (record: string) =>
    record.startsWith(version) ? record.slice(version.length) : null;
export function browserStorage(
    kind: 'localStorage' | 'sessionStorage',
    access: () => Pick<Storage, 'getItem' | 'setItem' | 'removeItem'> = () => window[kind]
) {
    function write(key: string, value: string | null) {
        try {
            const storage = access();
            const record = storage.getItem(prefix + key);
            if (record !== null && decode(record) === null) return;
            if (value === null) storage.removeItem(prefix + key);
            else storage.setItem(prefix + key, version + value);
        } catch {
            /* Storage can be disabled or full. */
        }
    }
    return {
        getItem(key: string) {
            try {
                const record = access().getItem(prefix + key);
                return record === null ? null : decode(record);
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
