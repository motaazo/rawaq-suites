// POST /api/guest/access  { code }
// يتحقق من رمز الضيف ويُنشئ جلسة HttpOnly موقّعة. لا يُعاد الرمز الصحيح أبداً إلى المتصفح.
import { airbnbBookings } from '../lib/airbnb.mjs';
import { loadConfig, matchCode, createSession, sessionCookie, json, checkRate, registerFailure, clearFailures } from '../lib/guest.mjs';

async function getRateStore() {
    try {
        const { getStore } = await import('@netlify/blobs');
        return getStore('rawaq-guest-rate');
    } catch {
        return null; // يعمل بدون حدّ محاولات إن لم يتوفر Blobs (مثلاً محلياً)
    }
}

export async function handleAccess(req, { config = loadConfig(), store, ip = 'unknown', now = Date.now(), getAirbnb = () => airbnbBookings({ now }) } = {}) {
    if (req.method !== 'POST') return json(405, { ok: false, error: 'method_not_allowed' }, { Allow: 'POST' });
    if (!config.ok) return json(503, { ok: false, error: 'not_configured' });

    const key = `ip:${ip}`;
    const rate = await checkRate(store, key, now);
    if (rate.blocked) return json(429, { ok: false, error: 'too_many_attempts' }, { 'Retry-After': '900' });

    let body = {};
    try {
        body = await req.json();
    } catch {
        body = {};
    }

    let booking = matchCode(config.codes, body.code, now);
    if (!booking && config.hasIcal) booking = matchCode(await getAirbnb().catch(() => []), body.code, now);
    if (!booking) {
        await registerFailure(store, key, rate.record, now);
        return json(401, { ok: false, error: 'invalid_code' });
    }

    await clearFailures(store, key);
    const { token, maxAge } = createSession(config.secret, booking, now);
    return json(200, { ok: true, redirect: '/rawaq-guide.html' }, { 'Set-Cookie': sessionCookie(token, maxAge) });
}

export default async (req, context) => handleAccess(req, { store: await getRateStore(), ip: context?.ip || 'unknown' });

export const config = { path: '/api/guest/access' };
