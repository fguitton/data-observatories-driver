#!/usr/bin/env bun
// The preview opens a browser-owned channel to Studio. Never load an access token into project code.
const [, , command, entry, ...flags] = process.argv;
if (command !== 'dev') {
    console.error('Usage: vizzy dev [project/screen.tsx] [--simulate | --mock]');
    process.exit(1);
}
const options = entry?.startsWith('--') ? [entry, ...flags] : flags;
if (options.some((flag) => !['--mock', '--simulate'].includes(flag)) || options.length > 1) {
    throw Error('Choose --simulate or --mock');
}
let file = entry && !entry.startsWith('--') ? entry : 'project/screen.tsx';
if ((!entry || entry.startsWith('--')) && !(await Bun.file(file).exists())) {
    const entries = [...new Bun.Glob('{elements/*.tsx,slides/*/screen.tsx}').scanSync('.')].sort();
    if (entries.length) file = entries[0]!;
}
process.argv = [process.execPath, import.meta.path, file, ...options];
await import('./playground');
console.log(
    'In Studio, open Code > Media > Local preview. Prepare the preview and paste this URL. Keep the panel open while testing.'
);
