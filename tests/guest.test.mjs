import { test } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig, parseCodes, verifySession, COOKIE_NAME } from '../netlify/lib/guest.mjs';
import { handleAccess } from '../netlify/functions/guest-access.mjs';
import { handleGuide } from '../netlify/functions/guest-guide.mjs';

const NOW = Date.parse('2026-12-01T12:00:00+03:00');
const ENV = {
    RAWAQ_SESSION_SECRET: 'x'.repeat(40),
    RAWAQ_GUEST_CODES: 'A7K29Q|A|2026-12-03\nZZ8811|B|2026-11-20',
    RAWAQ_GUIDE: JSON.stringify({
        common: { buildingName: 'مبنى تجريبي', mainDoorCode: '1111', wifiName: 'TestNet', checkoutTime: '12:00' },
        units: { A: { unitNumber: '1', unitDoorCode: 'AAAA', wifiPass: 'pass-a' }, B: { unitNumber: '2', unitDoorCode: 'BBBB' } }
    })
};
const config = loadConfig(ENV);

class MemoryStore {
    constructor() { this.m = new Map(); }
    async get(k) { return this.m.has(k) ? JSON.parse(this.m.get(k)) : null; }
    async setJSON(k, v) { this.m.set(k, JSON.stringify(v)); }
    async delete(k) { this.m.delete(k); }
}

const post = (code) => new Request('https://x.test/api/guest/access', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });
const cookieOf = (res) => res.headers.get('set-cookie')?.split(';')[0];

test('parseCodes يتجاهل الأسطر غير الصالحة', () => {
    assert.equal(parseCodes('A|1|2026-12-01, bad, B||2026-01-01, C|2|2026-13').length, 1);
});

test('الإعداد الناقص يعيد 503', async () => {
    const res = await handleAccess(post('A7K29Q'), { config: loadConfig({}), now: NOW });
    assert.equal(res.status, 503);
});

test('رمز صحيح ← جلسة HttpOnly آمنة + تحويل', async () => {
    const res = await handleAccess(post(' A7K29Q '), { config, store: new MemoryStore(), now: NOW });
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, redirect: '/rawaq-guide.html' });
    const sc = res.headers.get('set-cookie');
    for (const flag of ['HttpOnly', 'Secure', 'SameSite=Strict', 'Path=/api/guest']) assert.ok(sc.includes(flag), flag);
    assert.ok(!sc.includes('A7K29Q'), 'الرمز لا يظهر في الكوكي');
});

test('رمز منتهي أو خاطئ ← 401', async () => {
    assert.equal((await handleAccess(post('ZZ8811'), { config, now: NOW })).status, 401);
    assert.equal((await handleAccess(post('nope'), { config, now: NOW })).status, 401);
    assert.equal((await handleAccess(post(''), { config, now: NOW })).status, 401);
});

test('5 محاولات خاطئة تقفل العنوان، والنافذة تنتهي بعد 15 دقيقة', async () => {
    const store = new MemoryStore();
    for (let i = 0; i < 5; i++) assert.equal((await handleAccess(post('bad' + i), { config, store, ip: '1.2.3.4', now: NOW })).status, 401);
    assert.equal((await handleAccess(post('A7K29Q'), { config, store, ip: '1.2.3.4', now: NOW })).status, 429);
    assert.equal((await handleAccess(post('A7K29Q'), { config, store, ip: '5.6.7.8', now: NOW })).status, 200);
    assert.equal((await handleAccess(post('A7K29Q'), { config, store, ip: '1.2.3.4', now: NOW + 16 * 60000 })).status, 200);
});

test('GET على access ← 405', async () => {
    assert.equal((await handleAccess(new Request('https://x.test/api/guest/access'), { config, now: NOW })).status, 405);
});

test('الدليل بدون جلسة ← 401، وبجلسة ← بيانات وحدته فقط', async () => {
    assert.equal(handleGuide(new Request('https://x.test/api/guest/guide'), { config, now: NOW }).status, 401);
    const login = await handleAccess(post('A7K29Q'), { config, now: NOW });
    const res = handleGuide(new Request('https://x.test/api/guest/guide', { headers: { cookie: cookieOf(login) } }), { config, now: NOW });
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.unitDoorCode, 'AAAA');
    assert.equal(d.mainDoorCode, '1111');
    assert.equal(d.wifiPass, 'pass-a');
    assert.ok(!JSON.stringify(d).includes('BBBB'), 'لا تتسرب بيانات وحدة أخرى');
    assert.equal(res.headers.get('cache-control'), 'no-store');
});

test('الجلسة المزورة أو المنتهية مرفوضة', async () => {
    const login = await handleAccess(post('A7K29Q'), { config, now: NOW });
    const token = cookieOf(login).slice(COOKIE_NAME.length + 1);
    const [payload, mac] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ u: 'B', exp: NOW + 1e9 })).toString('base64url') + '.' + mac;
    assert.equal(verifySession(config.secret, forged, NOW), null);
    assert.equal(verifySession('y'.repeat(40), token, NOW), null);
    assert.equal(verifySession(config.secret, token, Date.parse('2026-12-04T00:00:01+03:00')), null);
    assert.ok(verifySession(config.secret, `${payload}.${mac}`, NOW));
});

test('بدون RAWAQ_GUIDE ← دليل افتراضي بلا رموز أبواب أو واي فاي', async () => {
    const cfg = loadConfig({ RAWAQ_SESSION_SECRET: ENV.RAWAQ_SESSION_SECRET, RAWAQ_GUEST_CODES: 'ABC123|B|2026-12-03' });
    assert.ok(cfg.ok);
    const login = await handleAccess(post('ABC123'), { config: cfg, now: NOW });
    const d = await handleGuide(new Request('https://x.test/api/guest/guide', { headers: { cookie: cookieOf(login) } }), { config: cfg, now: NOW }).json();
    assert.equal(d.unitNumber, 'B');
    assert.ok(d.whatsappUrl && d.mapUrl);
    for (const k of ['mainDoorCode', 'entranceCode', 'unitDoorCode', 'wifiPass']) assert.equal(d[k], undefined, k);
});

test('RAWAQ_GUIDE بصيغة خاطئة ← 503 بدل بيانات ناقصة', async () => {
    const cfg = loadConfig({ ...ENV, RAWAQ_GUIDE: '{bad json' });
    assert.equal((await handleAccess(post('A7K29Q'), { config: cfg, now: NOW })).status, 503);
});
