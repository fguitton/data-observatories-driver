import { expect, test } from 'bun:test';

import { eventTitle, reasonText } from '../../src/lib/activityWords';

// Flow review 12: Activity reads in sentences, never as codes in title case.
test('event titles are sentences', () => {
    expect(eventTitle('WS_MESSAGE_DENIED', 'denied')).toBe('Live message refused');
    expect(eventTitle('workspace.draft-build', 'failure')).toBe('Draft build failed');
    expect(eventTitle('workspace.draft-build', 'success')).toBe('Draft build');
    expect(eventTitle('ASSET_TRASHED', 'success')).toBe('Media file moved to Trash');
    expect(eventTitle('UPLOAD_TOKEN_REVOKED', 'success')).toBe('Upload link withdrawn');
    expect(eventTitle('PORTAL_BIND_SUCCEEDED', 'success')).toBe('Shown on a display');
});

test('reasons are plain causes', () => {
    expect(reasonText('HTTP_409')).toBe('Someone else changed it first');
    expect(reasonText('HTTP_502')).toBe('The server had a problem');
    expect(reasonText('PROJECT_VIEW_FORBIDDEN')).toBe('Not on this project');
    expect(reasonText('ASSET_FILE_NOT_FOUND')).toBe('The media file is missing');
    expect(reasonText('INVALID_TILE_COORDINATES')).toBe('Invalid map tile coordinates');
});
