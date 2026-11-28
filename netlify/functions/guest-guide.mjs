// GET /api/guest/guide — يعيد بيانات دليل الضيف لوحدته فقط، بشرط وجود جلسة صالحة.
import { loadConfig, verifySession, readCookie, buildGuide, json } from '../lib/guest.mjs';

export function handleGuide(req, { config = loadConfig(), now = Date.now() } = {}) {
    if (req.method !== 'GET') return json(405, { ok: false, error: 'method_not_allowed' }, { Allow: 'GET' });
    if (!config.ok) return json(503, { ok: false, error: 'not_configured' });

    const session = verifySession(config.secret, readCookie(req), now);
    if (!session) return json(401, { ok: false, error: 'unauthorized' });

    const guide = buildGuide(config.guide, session.u);
    if (!guide) return json(403, { ok: false, error: 'unit_not_found' });
    return json(200, guide);
}

export default async (req) => handleGuide(req);

export const config = { path: '/api/guest/guide' };
