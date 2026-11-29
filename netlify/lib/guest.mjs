// منطق دليل الضيف المشترك بين الدالتين: قراءة الإعدادات، التحقق من الرمز، توقيع الجلسة.
// كل البيانات الحساسة (الرموز، أرقام الأبواب، الواي فاي) تأتي من متغيرات البيئة في Netlify فقط.
import { createHmac, timingSafeEqual } from 'node:crypto';

export const COOKIE_NAME = 'rawaq_guest';

/** الدليل الافتراضي: معلومات عامة فقط، والمضيف يرسل رموز الدخول عبر واتساب */
export const DEFAULT_GUIDE = {
    common: {
        buildingName: 'أجنحة رواق — حي ثروة، الخبر',
        mapUrl: 'https://maps.app.goo.gl/SZ681VyfogaXS9JE6',
        checkoutTime: '12:00 ظهراً',
        whatsappUrl: 'https://wa.me/966505868505'
    },
    units: { A: { unitNumber: 'A' }, B: { unitNumber: 'B' }, C: { unitNumber: 'C' } }
};
const MAX_SESSION_SECONDS = 30 * 24 * 3600;
const TZ_OFFSET = '+03:00'; // توقيت الرياض

const env = (name, source) => (source ?? process.env)[name];

/** يقرأ الرموز من RAWAQ_GUEST_CODES بصيغة: الرمز|الوحدة|تاريخ-آخر-يوم (YYYY-MM-DD)، مفصولة بفاصلة أو سطر جديد */
export function parseCodes(raw) {
    if (!raw) return [];
    return raw
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean)
        .map((entry) => {
            const [code, unit, until] = entry.split('|').map((p) => p?.trim());
            if (!code || !unit || !/^\d{4}-\d{2}-\d{2}$/.test(until || '')) return null;
            // صالح حتى نهاية اليوم المحدد بتوقيت الرياض
            const expires = Date.parse(`${until}T23:59:59${TZ_OFFSET}`);
            if (Number.isNaN(expires)) return null;
            return { code, unit, expires };
        })
        .filter(Boolean);
}

export function loadConfig(source) {
    const secret = env('RAWAQ_SESSION_SECRET', source);
    const codes = parseCodes(env('RAWAQ_GUEST_CODES', source));
    // RAWAQ_GUIDE اختياري: بدونه يُستخدم الدليل الافتراضي (بلا رموز أبواب أو واي فاي)
    let guide = DEFAULT_GUIDE;
    const rawGuide = env('RAWAQ_GUIDE', source);
    if (rawGuide) {
        try {
            guide = JSON.parse(rawGuide);
        } catch {
            guide = null; // صيغة خاطئة ← الخدمة تُعلن أنها غير مفعلة بدل عرض بيانات ناقصة
        }
    }
    const hasIcal = ['A', 'B', 'C'].some((u) => /^https:\/\//.test(env(`RAWAQ_ICAL_${u}`, source) || ''));
    // يكفي وجود رموز يدوية أو تقويم Airbnb واحد على الأقل
    const ok = Boolean(secret && secret.length >= 32 && (codes.length || hasIcal) && guide && guide.units);
    return { ok, secret, codes, guide, hasIcal };
}

function safeEqual(a, b) {
    const x = Buffer.from(String(a));
    const y = Buffer.from(String(b));
    if (x.length !== y.length) {
        timingSafeEqual(x, x); // وقت ثابت تقريباً حتى عند اختلاف الطول
        return false;
    }
    return timingSafeEqual(x, y);
}

/** يعيد الحجز المطابق للرمز إن كان صالحاً وغير منتهٍ */
export function matchCode(codes, input, now = Date.now()) {
    const normalized = String(input ?? '').trim().replace(/\s+/g, '');
    if (!normalized || normalized.length > 64) return null;
    let found = null;
    for (const c of codes) {
        const candidate = c.source === 'airbnb' ? normalized.toUpperCase() : normalized; // رموز Airbnb لا تتأثر بحالة الأحرف
        if (safeEqual(c.code, candidate) && c.expires > now) found = c; // لا نخرج مبكراً
    }
    return found;
}

const b64url = (buf) => Buffer.from(buf).toString('base64url');
const sign = (secret, data) => createHmac('sha256', secret).update(data).digest('base64url');

export function createSession(secret, booking, now = Date.now()) {
    const exp = Math.min(booking.expires, now + MAX_SESSION_SECONDS * 1000);
    const payload = b64url(JSON.stringify({ u: booking.unit, exp }));
    return { token: `${payload}.${sign(secret, payload)}`, maxAge: Math.max(0, Math.floor((exp - now) / 1000)) };
}

export function verifySession(secret, token, now = Date.now()) {
    if (!token || typeof token !== 'string' || !token.includes('.')) return null;
    const [payload, mac] = token.split('.');
    if (!payload || !mac || !safeEqual(sign(secret, payload), mac)) return null;
    try {
        const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
        if (typeof data.exp !== 'number' || data.exp <= now || typeof data.u !== 'string') return null;
        return data;
    } catch {
        return null;
    }
}

export function readCookie(req, name = COOKIE_NAME) {
    const header = req.headers.get('cookie') || '';
    for (const part of header.split(';')) {
        const [k, ...v] = part.trim().split('=');
        if (k === name) return v.join('=');
    }
    return null;
}

export function sessionCookie(token, maxAge) {
    return `${COOKIE_NAME}=${token}; Path=/api/guest; HttpOnly; Secure; SameSite=Strict; Max-Age=${maxAge}`;
}

export const json = (status, body, headers = {}) =>
    new Response(JSON.stringify(body), {
        status,
        headers: {
            'Content-Type': 'application/json; charset=utf-8',
            'Cache-Control': 'no-store',
            'X-Content-Type-Options': 'nosniff',
            ...headers
        }
    });

/** حدّ المحاولات: 5 محاولات خاطئة لكل عنوان IP خلال 15 دقيقة */
export const RATE = { max: 5, windowMs: 15 * 60 * 1000 };

export async function checkRate(store, key, now = Date.now()) {
    if (!store) return { blocked: false, record: null };
    const record = (await store.get(key, { type: 'json' }).catch(() => null)) || { n: 0, t: now };
    if (now - record.t > RATE.windowMs) return { blocked: false, record: { n: 0, t: now } };
    return { blocked: record.n >= RATE.max, record };
}

export async function registerFailure(store, key, record, now = Date.now()) {
    if (!store) return;
    const next = record && now - record.t <= RATE.windowMs ? { n: record.n + 1, t: record.t } : { n: 1, t: now };
    await store.setJSON(key, next).catch(() => {});
}

export async function clearFailures(store, key) {
    if (!store) return;
    await store.delete(key).catch(() => {});
}

/** يدمج بيانات المبنى المشتركة مع بيانات الوحدة المحددة */
export function buildGuide(guide, unit) {
    const unitData = guide.units?.[unit];
    if (!unitData) return null;
    const pick = ({ buildingName, mapUrl, mainDoorCode, floorNumber, unitNumber, entranceCode, apartmentNumber, unitDoorCode, wifiName, wifiPass, checkoutTime, whatsappUrl }) =>
        ({ buildingName, mapUrl, mainDoorCode, floorNumber, unitNumber, entranceCode, apartmentNumber, unitDoorCode, wifiName, wifiPass, checkoutTime, whatsappUrl });
    return pick({ ...(guide.common || {}), ...unitData });
}
