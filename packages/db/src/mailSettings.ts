/** Shared by admin writes, server reads and the offline upgrade. Never include values in errors. */
export function validMailSetting(key: string, value: unknown) {
    switch (key) {
        case 'smtp.host':
        case 'smtp.user':
        case 'smtp.pass':
        case 'smtp.from':
            return typeof value === 'string' && value.trim().length > 0;
        case 'smtp.tlsServername':
            return typeof value === 'string';
        case 'smtp.secure':
        case 'smtp.requireTLS':
        case 'smtp.ignoreTLS':
        case 'smtp.tlsRejectUnauthorized':
            return typeof value === 'boolean';
        case 'smtp.port':
        case 'smtp.connectionTimeoutMs':
            return (
                typeof value === 'number' &&
                Number.isSafeInteger(value) &&
                value > 0 &&
                value <= (key === 'smtp.port' ? 65535 : 2147483647)
            );
        default:
            return true;
    }
}
