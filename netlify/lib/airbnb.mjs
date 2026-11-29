// قراءة تقويم Airbnb (iCal) لكل جناح، واستخراج رموز تأكيد الحجوزات لاستخدامها كرموز دخول.
// متغيرات البيئة: RAWAQ_ICAL_A و RAWAQ_ICAL_B و RAWAQ_ICAL_C (رابط "تصدير التقويم" من Airbnb).

const TZ_OFFSET = '+03:00';
const CACHE_MS = 10 * 60 * 1000; // تحديث التقويم كل 10 دقائق كحد أقصى
const UNITS = ['A', 'B', 'C'];

/** يفك سطور iCal المطوية ويحوّل الأحداث إلى كائنات بسيطة */
export function parseIcs(text) {
    const lines = String(text || '')
        .replace(/\r\n/g, '\n')
        .replace(/\n[ \t]/g, '') // فك الأسطر المطوية
        .split('\n');
    const events = [];
    let cur = null;
    for (const line of lines) {
        if (line === 'BEGIN:VEVENT') cur = {};
        else if (line === 'END:VEVENT') {
            if (cur) events.push(cur);
            cur = null;
        } else if (cur) {
            const i = line.indexOf(':');
            if (i < 0) continue;
            const key = line.slice(0, i).split(';')[0].toUpperCase();
            cur[key] = line.slice(i + 1);
        }
    }
    return events;
}

const icsDate = (v) => {
    const m = /^(\d{4})(\d{2})(\d{2})/.exec(v || '');
    return m ? `${m[1]}-${m[2]}-${m[3]}` : null;
};

/** يستخرج الحجوزات: رمز التأكيد من رابط الحجز، وتاريخ الخروج */
export function bookingsFromIcs(text, unit) {
    const out = [];
    for (const ev of parseIcs(text)) {
        const desc = (ev.DESCRIPTION || '').replace(/\\n/g, '\n').replace(/\\,/g, ',');
        const m = /reservations\/details\/([A-Z0-9]{6,14})/i.exec(desc);
        const checkout = icsDate(ev.DTEND);
        if (!m || !checkout) continue; // الأيام المحجوبة يدوياً لا تحتوي رابط حجز
        // صالح حتى نهاية يوم الخروج بتوقيت الرياض
        const expires = Date.parse(`${checkout}T23:59:59${TZ_OFFSET}`);
        out.push({ code: m[1].toUpperCase(), unit, expires, source: 'airbnb' });
    }
    return out;
}

export function icalUrls(source = process.env) {
    return UNITS.map((u) => [u, source[`RAWAQ_ICAL_${u}`]]).filter(([, url]) => url && /^https:\/\//.test(url));
}

let memo = { at: 0, bookings: [] };

/**
 * يجلب حجوزات Airbnb لكل الأجنحة مع تخزين مؤقت.
 * fetchImpl و now قابلان للحقن في الاختبارات.
 */
export async function airbnbBookings({ urls = icalUrls(), fetchImpl = fetch, now = Date.now(), force = false } = {}) {
    if (!urls.length) return [];
    if (!force && now - memo.at < CACHE_MS) return memo.bookings;
    const results = await Promise.all(
        urls.map(async ([unit, url]) => {
            try {
                const r = await fetchImpl(url, { headers: { 'User-Agent': 'rawaq-suites/1.0' }, signal: AbortSignal.timeout(8000) });
                if (!r.ok) return null;
                return bookingsFromIcs(await r.text(), unit);
            } catch {
                return null;
            }
        })
    );
    // إذا فشل جلب تقويم جناح، نُبقي آخر نسخة ناجحة له بدل رفض ضيوفه
    const bookings = [];
    results.forEach((list, i) => {
        const unit = urls[i][0];
        bookings.push(...(list ?? memo.bookings.filter((b) => b.unit === unit)));
    });
    memo = { at: now, bookings };
    return bookings;
}

export function resetAirbnbCache() {
    memo = { at: 0, bookings: [] };
}
