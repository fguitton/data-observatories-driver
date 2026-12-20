/**
 * Plain words for sign-in failures. The auth server answers with codes such as
 * `INVALID_ORIGIN` or `INVALID_OTP`; people see what went wrong and what to do, never the code.
 */

import { NOT_ADDED } from '@repo/db/sign-in';

export type AuthFailure = { code?: string; message?: string; status?: number } | null | undefined;

export type AuthStep = 'send-code' | 'check-code';

const CODE_REJECTED = new Set(['INVALID_OTP', 'OTP_EXPIRED']);

export function authFailureMessage(step: AuthStep, error: AuthFailure): string {
    const code = error?.code ?? '';
    // Decision 111: no account and not on an allowed domain, at either step.
    if (code === NOT_ADDED.code) return NOT_ADDED.message;
    if (step === 'check-code') {
        if (CODE_REJECTED.has(code))
            return 'That code is wrong or has expired. Check it, or send a new one.';
        if (code === 'TOO_MANY_ATTEMPTS') return 'Too many tries with this code. Send a new one.';
        return "We couldn't check the code. Try again.";
    }
    if (code === 'OTP_UNAVAILABLE')
        return 'We couldn’t send your sign-in email. Try again later or contact an administrator.';
    if (error?.status === 429 || /^Too many /.test(error?.message ?? ''))
        return 'Too many codes were requested. Wait a few minutes, then try again.';
    return "We couldn't send a code. Try again.";
}
