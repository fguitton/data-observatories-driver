/**
 * Activity in words (flow review 12): each event reads as a short sentence and each reason as a
 * plain cause, so the log never shows codes like "Ws Message Denied" or "Http 409". The code
 * itself stays beside the row for whoever needs to search for it.
 */

/** Whole titles where the words of the code would not read well. */
const TITLES: Record<string, string> = {
    ACCESS_TOKEN_CREATED: 'Access token created',
    ACCESS_TOKEN_REFUSED: 'Git refused an access token',
    ACCESS_TOKEN_RENEWED: 'Access token renewed',
    ACCESS_TOKEN_REVOKED: 'Access token revoked',
    ACCESS_TOKENS_REVOKED: 'All of someone’s access tokens revoked',
    ACTOR_AUTH_CONTEXT_DENIED: 'Request refused: who sent it is unknown',
    ADMIN_CONFIG_UPDATED: 'Settings changed',
    ADMIN_PROJECT_COLLABORATORS_UPDATED: 'People on a project changed',
    ADMIN_SMTP_TEST_SENT: 'Test email sent',
    ADMIN_UPLOAD_TOKEN_CREATED: 'Upload link made',
    ADMIN_USER_IMPERSONATION_ENDED: 'Stopped acting as someone else',
    ADMIN_USER_IMPERSONATION_STARTED: 'Started acting as someone else',
    ADMIN_USER_ROLE_UPDATED: 'Someone’s role changed',
    ADMIN_USER_TRUSTED_PUBLISHER_UPDATED: 'Trusted publisher changed',
    ASSET_READ_NOT_FOUND: 'Media file not found',
    AUDIT_FAILURES_CLEARED: 'Lost audit entries marked as seen',
    AUTH_HANDLER_DENIED: 'Sign-in refused',
    AUTH_HANDLER_FAILED: 'Sign-in failed',
    AUTH_HANDLER_SUCCESS: 'Signed in',
    BRANCH_HEAD_CREATED: 'Experiment started',
    COMMIT_SLIDE_COPIED: 'Slide duplicated',
    COMMIT_SLIDE_DELETED: 'Slide deleted',
    COMMIT_SLIDE_DELETE_BLOCKED: 'Slide not deleted: it is the last one',
    CSP_VIOLATION_REPORTED: 'Browser blocked content on a page',
    DEVICE_SEEN: 'Device checked in',
    MUTABLE_HEAD_ENSURED: 'Shared draft opened',
    PERSON_ADDED: 'Person added',
    PORTAL_BIND_DENIED: 'Show on display refused',
    PORTAL_BIND_FAILED: 'Show on display failed',
    PORTAL_BIND_SUCCEEDED: 'Shown on a display',
    PROJECT_UPDATE: 'Project changed',
    PROJECTS_FN_ACCESS_DENIED: 'Project request refused',
    SIGNAGE_GALLERY_LEFT: 'The Gallery left, so the signage loop took the display back',
    START_ROUTE_RATE_LIMITED: 'Too many page requests',
    TRASH_EMPTIED: 'Trash emptied',
    WALL_PRESENTATION_STOPPED: 'Presentation stopped on a display',
    WALL_SCREENS_RELOADED: 'Display screens reloaded',
    WEB_SCREENSHOT_CREATED: 'Web page captured',
    WS_BIND_WALL_DENIED: 'Display connection refused',
    WS_HANDSHAKE_DENIED: 'Live connection refused',
    WS_MESSAGE_DENIED: 'Live message refused',
    WS_MESSAGE_RATE_LIMITED: 'Too many live messages',
    WS_SESSION_DENIED: 'Live session refused',
    YJS_SESSION_DENIED: 'Shared editing refused'
};

/** Words for the parts of other codes; a part not here is read as written, in lower case. */
const WORDS: Record<string, string> = {
    admin: '',
    asset: 'media file',
    bootstrap: 'first-run setup',
    commit: 'version',
    config: 'settings',
    custom: 'custom',
    html: 'page',
    library: 'library',
    media: 'media',
    portal: 'controller',
    proxy: 'web page',
    signage: 'signage',
    slideshow: 'loop',
    smtp: 'mail settings',
    stage: 'presentation',
    tile: 'map tile',
    token: 'link',
    wall: 'display',
    ws: 'live',
    yjs: 'shared editing',
    // Verbs, last in a code.
    created: 'made',
    deleted: 'deleted',
    denied: 'refused',
    failed: 'failed',
    finalized: 'finished',
    issued: 'given',
    purged: 'deleted for good',
    read: 'opened',
    rejected: 'refused',
    restored: 'restored',
    revoked: 'withdrawn',
    succeeded: 'done',
    trashed: 'moved to Trash',
    updated: 'changed'
};

const sentence = (text: string) => {
    const words = text.replace(/\s+/g, ' ').trim();
    return words ? words.charAt(0).toUpperCase() + words.slice(1) : 'Something happened';
};

function fromParts(code: string) {
    return sentence(
        code
            .split(/[_.:\-/]+/)
            .filter(Boolean)
            .map((part) => {
                const key = part.toLowerCase();
                return key in WORDS ? WORDS[key] : key;
            })
            .join(' ')
    );
}

/** An event's title, as a sentence. Studio's workspace actions also say how they ended. */
export function eventTitle(action: string | null | undefined, outcome?: string | null) {
    if (!action) return 'Something happened';
    if (TITLES[action]) return TITLES[action];
    if (action.startsWith('workspace.')) {
        const what = fromParts(action.slice('workspace.'.length));
        if (outcome === 'denied') return what + ' refused';
        if (outcome === 'failure' || outcome === 'error') return what + ' failed';
        return what;
    }
    return fromParts(action);
}

const HTTP: Record<number, string> = {
    400: 'The request wasn’t complete',
    401: 'Not signed in',
    403: 'Not allowed',
    404: 'Not found',
    409: 'Someone else changed it first',
    413: 'Too large',
    429: 'Too many requests'
};

/** Plain causes for reason codes that the words of the code would not explain. */
const REASONS: Record<string, string> = {
    ASSET_FILE_NOT_FOUND: 'The media file is missing',
    ASSET_RECORD_NOT_FOUND: 'The media file no longer exists',
    AUTH_REQUIRED: 'Not signed in',
    FORBIDDEN: 'Not allowed',
    FORBIDDEN_ORIGIN: 'Sent from another site',
    FORBIDDEN_ROLE: 'Their role doesn’t allow it',
    FORBIDDEN_WALL_SCOPE: 'Not allowed on this display',
    INVALID_OR_EXPIRED_TOKEN: 'The link had expired or wasn’t valid',
    LAST_SLIDE: 'It is the last slide',
    MISSING_ACTOR: 'Not signed in',
    MISSING_SESSION: 'Not signed in',
    MISSING_SESSION_RECOMPUTE: 'Not signed in',
    NO_CONNECTED_WALL_NODES: 'No screen of the display was connected',
    PROJECT_AUDIT_VIEW_FORBIDDEN: 'Not allowed to see this project’s activity',
    PROJECT_EDIT_FORBIDDEN: 'Not an editor of this project',
    PROJECT_EDIT_FORBIDDEN_RECOMPUTE: 'Not an editor of this project',
    PROJECT_OWNER_REQUIRED: 'Only an owner may do this',
    PROJECT_PUBLISH_FORBIDDEN: 'Not allowed to publish',
    PROJECT_VIEW_FORBIDDEN: 'Not on this project',
    PROJECT_VIEW_FORBIDDEN_RECOMPUTE: 'Not on this project',
    RATE_LIMITED: 'Too many requests',
    TOKEN_EXPIRED: 'The token had expired',
    TOKEN_REVOKED: 'The token was revoked',
    UNAUTHORIZED: 'Not signed in',
    WORKER_HEARTBEAT_STALLED: 'The worker stopped responding',
    WS_BINARY_UNAUTHORIZED: 'Not allowed to send that',
    WS_JSON_UNAUTHORIZED: 'Not allowed to send that'
};

/** A reason, as a plain cause. */
export function reasonText(code: string | null | undefined) {
    if (!code) return '';
    const http = /^HTTP_(\d{3})$/.exec(code);
    if (http) {
        const status = Number(http[1]);
        return HTTP[status] ?? (status >= 500 ? 'The server had a problem' : 'The request failed');
    }
    return REASONS[code] ?? fromParts(code);
}
