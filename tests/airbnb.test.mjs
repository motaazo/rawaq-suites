import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIcs, bookingsFromIcs, airbnbBookings, resetAirbnbCache } from '../netlify/lib/airbnb.mjs';
import { loadConfig } from '../netlify/lib/guest.mjs';
import { handleAccess } from '../netlify/functions/guest-access.mjs';
import { handleGuide } from '../netlify/functions/guest-guide.mjs';

// نموذج مطابق لصيغة تصدير Airbnb: حجز، ويوم محجوب يدوياً، وسطر مطوي
const ICS = [
    'BEGIN:VCALENDAR', 'PRODID:-//Airbnb Inc//Hosting Calendar 1.0//EN', 'VERSION:2.0',
    'BEGIN:VEVENT', 'DTEND;VALUE=DATE:20261205', 'DTSTART;VALUE=DATE:20261202', 'UID:abc@airbnb.com',
    'DESCRIPTION:Reservation URL: https://www.airbnb.com/hosting/reservations/details/HMABC12345\\nPhone Num',
    ' ber (Last 4 Digits): 1234', 'SUMMARY:Reserved', 'END:VEVENT',
    'BEGIN:VEVENT', 'DTEND;VALUE=DATE:20261210', 'DTSTART;VALUE=DATE:20261208', 'UID:blk@airbnb.com',
    'SUMMARY:Airbnb (Not available)', 'END:VEVENT', 'END:VCALENDAR'
].join('\r\n');

const NOW = Date.parse('2026-12-01T12:00:00+03:00');
const ENV = { RAWAQ_SESSION_SECRET: 'x'.repeat(40), RAWAQ_ICAL_B: 'https://www.airbnb.com/calendar/ical/1.ics?s=t' };
const post = (code) => new Request('https://x.test/api/guest/access', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }) });

test('parseIcs يفك الأسطر المطوية', () => {
    const ev = parseIcs(ICS);
    assert.equal(ev.length, 2);
    assert.ok(ev[0].DESCRIPTION.includes('Last 4 Digits'));
});

test('bookingsFromIcs يستخرج رمز التأكيد ويتجاهل الأيام المحجوبة', () => {
    const b = bookingsFromIcs(ICS, 'B');
    assert.equal(b.length, 1);
    assert.equal(b[0].code, 'HMABC12345');
    assert.equal(b[0].unit, 'B');
    assert.equal(b[0].expires, Date.parse('2026-12-05T23:59:59+03:00'));
});

test('تقويم Airbnb وحده يكفي لتفعيل الخدمة', () => {
    assert.ok(loadConfig(ENV).ok);
    assert.ok(!loadConfig({ RAWAQ_SESSION_SECRET: 'x'.repeat(40) }).ok);
});

test('رمز تأكيد Airbnb يفتح دليل جناحه، بأحرف صغيرة ومسافات أيضاً', async () => {
    const config = loadConfig(ENV);
    const getAirbnb = async () => bookingsFromIcs(ICS, 'B');
    const res = await handleAccess(post(' hmabc 12345 '), { config, now: NOW, getAirbnb });
    assert.equal(res.status, 200);
    const cookie = res.headers.get('set-cookie').split(';')[0];
    const d = await handleGuide(new Request('https://x.test/api/guest/guide', { headers: { cookie } }), { config, now: NOW }).json();
    assert.equal(d.unitNumber, 'B');
});

test('رمز Airbnb بعد يوم الخروج أو غير موجود ← 401', async () => {
    const config = loadConfig(ENV);
    const getAirbnb = async () => bookingsFromIcs(ICS, 'B');
    assert.equal((await handleAccess(post('HMABC12345'), { config, now: Date.parse('2026-12-06T00:00:01+03:00'), getAirbnb })).status, 401);
    assert.equal((await handleAccess(post('HMZZZ99999'), { config, now: NOW, getAirbnb })).status, 401);
});

test('فشل جلب التقويم لا يكسر الخدمة، ويُبقي آخر نسخة ناجحة', async () => {
    resetAirbnbCache();
    const urls = [['B', 'https://example.test/b.ics']];
    const ok = async () => new Response(ICS);
    const fail = async () => { throw new Error('down'); };
    assert.equal((await airbnbBookings({ urls, fetchImpl: ok, now: NOW })).length, 1);
    assert.equal((await airbnbBookings({ urls, fetchImpl: fail, now: NOW + 11 * 60000 })).length, 1);
    resetAirbnbCache();
    assert.equal((await airbnbBookings({ urls, fetchImpl: fail, now: NOW })).length, 0);
});

test('التخزين المؤقت: لا يعيد الجلب قبل 10 دقائق', async () => {
    resetAirbnbCache();
    let calls = 0;
    const urls = [['B', 'https://example.test/b.ics']];
    const f = async () => { calls++; return new Response(ICS); };
    await airbnbBookings({ urls, fetchImpl: f, now: NOW });
    await airbnbBookings({ urls, fetchImpl: f, now: NOW + 5 * 60000 });
    assert.equal(calls, 1);
    await airbnbBookings({ urls, fetchImpl: f, now: NOW + 11 * 60000 });
    assert.equal(calls, 2);
});
