import '@tanstack/react-start/server-only';
import { db } from '@repo/db';
import { getSmtpConfig } from '@repo/db/config';
import { OtpEmail } from '@repo/emails/OtpEmail';
import { env, splitCsv } from '@repo/env';
import { mongodbAdapter } from 'better-auth/adapters/mongodb';
import { betterAuth } from 'better-auth/minimal';
import { admin, emailOTP, testUtils } from 'better-auth/plugins';
import { tanstackStartCookies } from 'better-auth/tanstack-start';
import { render } from 'react-email';

import { accountAdmin } from './accountRoles';
import { allowedDomains } from './allowedDomains';
import { dispatchCode, handleSignIn, peerHeader } from './dispatch';
import { buildAllowedHosts, buildTrustedOrigins } from './origins';
import { createSmtpTransport } from './smtp';

const allowedHosts = splitCsv(env.ALLOWED_HOSTS);
const trustedOrigins = splitCsv(env.TRUSTED_ORIGINS);

function toOrigin(value: string): string | null {
    try {
        return new URL(value).origin;
    } catch {
        return null;
    }
}

const development = env.NODE_ENV !== 'production';
const safeAllowedHosts = buildAllowedHosts(allowedHosts, env.VITE_BASE_URL, development);
const trustedOriginSeeds = buildTrustedOrigins(trustedOrigins, env.VITE_BASE_URL, development);

/** Origins trusted for sign-in and other browser-only requests: the configured origins and this
 * request's own origin when its host is allowed. */
export async function trustedOriginsFor(request?: Request) {
    const origins = new Set(trustedOriginSeeds);
    if (request) {
        const requestOrigin = toOrigin(request.url);
        if (requestOrigin) {
            try {
                const parsed = new URL(requestOrigin);
                if (
                    safeAllowedHosts.includes(parsed.host) ||
                    safeAllowedHosts.includes(parsed.hostname)
                ) {
                    origins.add(requestOrigin);
                }
            } catch {
                // Non-URL or unparseable origin ignored
            }
        }
    }
    return Array.from(origins);
}

const otpRateLimitMap = new Map<string, number[]>();
const OTP_WINDOW_MS = 5 * 60 * 1000;
const OTP_MAX_PER_WINDOW = 3;

function checkOtpRateLimit(email: string): boolean {
    const normalized = email.trim().toLowerCase();
    const now = Date.now();
    const timestamps = (otpRateLimitMap.get(normalized) ?? []).filter(
        (ts) => now - ts < OTP_WINDOW_MS
    );
    if (timestamps.length >= OTP_MAX_PER_WINDOW) {
        return false;
    }
    timestamps.push(now);
    otpRateLimitMap.set(normalized, timestamps);
    if (otpRateLimitMap.size > 10_000) {
        for (const [k, list] of otpRateLimitMap) {
            if (list.every((ts) => now - ts >= OTP_WINDOW_MS)) {
                otpRateLimitMap.delete(k);
            }
        }
    }
    return true;
}

const otpIpRateLimitMap = new Map<string, number[]>();
const OTP_IP_WINDOW_MS = 10 * 60 * 1000;
const OTP_IP_MAX_PER_WINDOW = 5;

function checkOtpIpRateLimit(ip: string): boolean {
    if (!ip || ip === 'unknown') return true;
    const now = Date.now();
    const timestamps = (otpIpRateLimitMap.get(ip) ?? []).filter(
        (ts) => now - ts < OTP_IP_WINDOW_MS
    );
    if (timestamps.length >= OTP_IP_MAX_PER_WINDOW) {
        return false;
    }
    timestamps.push(now);
    otpIpRateLimitMap.set(ip, timestamps);
    if (otpIpRateLimitMap.size > 10_000) {
        for (const [k, list] of otpIpRateLimitMap) {
            if (list.every((ts) => now - ts >= OTP_IP_WINDOW_MS)) {
                otpIpRateLimitMap.delete(k);
            }
        }
    }
    return true;
}

let otpGlobalTimestamps: number[] = [];
const OTP_GLOBAL_WINDOW_MS = 60 * 1000;
const OTP_GLOBAL_MAX_PER_WINDOW = 30;

function checkOtpGlobalRateLimit(): boolean {
    const now = Date.now();
    otpGlobalTimestamps = otpGlobalTimestamps.filter((ts) => now - ts < OTP_GLOBAL_WINDOW_MS);
    if (otpGlobalTimestamps.length >= OTP_GLOBAL_MAX_PER_WINDOW) {
        return false;
    }
    otpGlobalTimestamps.push(now);
    return true;
}

const core = betterAuth({
    advanced: { ipAddress: { ipAddressHeaders: [peerHeader] } },
    baseURL: {
        allowedHosts: safeAllowedHosts,
        fallback: safeAllowedHosts[0]
    },
    trustedOrigins: trustedOriginsFor,
    secret:
        env.SERVER_AUTH_SECRET ||
        (env.NODE_ENV === 'production'
            ? (() => {
                  throw new Error('SERVER_AUTH_SECRET must be set in production');
              })()
            : 'degraded-mode-secret'),
    telemetry: {
        enabled: false
    },
    database: mongodbAdapter(db),
    user: {
        additionalFields: {
            permissionsVersion: {
                type: 'number',
                required: false,
                defaultValue: 1,
                input: false,
                returned: false
            },
            trustedPublisher: {
                type: 'boolean',
                required: false,
                defaultValue: false,
                input: false
            },
            lastSeen: {
                type: 'date',
                required: false,
                input: false
            }
        }
    },

    // https://www.better-auth.com/docs/integrations/tanstack#usage-tips
    plugins: [
        admin(accountAdmin),
        allowedDomains(db),
        ...(env.NODE_ENV === 'test' ? [testUtils()] : []),
        emailOTP({
            sendVerificationOTP: async ({ email, otp }) =>
                dispatchCode(
                    (ip) =>
                        env.NODE_ENV === 'test' ||
                        (checkOtpRateLimit(email) &&
                            checkOtpIpRateLimit(ip) &&
                            checkOtpGlobalRateLimit()),
                    async () => {
                        const smtp = await getSmtpConfig();
                        if (!smtp) throw Error('SMTP configuration missing');
                        const transport = await createSmtpTransport(smtp);
                        const html = await render(OtpEmail({ otp }));
                        await transport.sendMail({
                            from: smtp.from,
                            to: email,
                            subject: 'Your Vizzy Studio sign-in code',
                            html
                        });
                    }
                )
        }),
        tanstackStartCookies()
    ],

    // https://www.better-auth.com/docs/concepts/session-management#session-caching
    session: {
        cookieCache: {
            enabled: true,
            maxAge: 5 * 60 // 5 minutes
        }
    }
});

export const auth = { ...core, handler: (request: Request) => handleSignIn(request, core.handler) };
