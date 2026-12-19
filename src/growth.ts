// v1.4 features: devices and contact preferences, AI search, recommendations, calendar sync (iCal),
// corporate accounts and quotes, owner payouts and M-Pesa refunds.
import { Hono } from 'hono';
import { AppEnv, Env, addDays, isValidDate, newId, newReference, nightsBetween, normalizeKenyanPhone, parseJson, safeEqual, todayNairobi } from './lib';
import { Ctx, OFFER_PERCENT_SQL, fail, notify, notifyAdmins, optionalUserId, propertyJson, requireAuth, requireRole, audit } from './shared';
import { applyDisbursementResult, owedTo, parseB2cResult, startPayout, startRefund } from './money';
import { lockUnitStatements } from './layout';
import { KIND_LABEL, docsFor } from './documents';

export const growth = new Hono<AppEnv>();
export const bizGrowth = new Hono<AppEnv>();
export const adminGrowth = new Hono<AppEnv>();
bizGrowth.use('*', requireRole('business', 'admin'));
adminGrowth.use('*', requireRole('admin'));

const CATEGORIES = ['hotel', 'resort', 'lodge', 'guesthouse', 'apartment', 'boutique', 'homestay', 'bnb', 'hostel'];
const AMENITIES = ['wifi', 'pool', 'parking', 'restaurant', 'breakfast', 'conference', 'accessible', 'pets', 'gym', 'beach'];

// ================================================================== devices and preferences
growth.get('/me/preferences', requireAuth, async (c) => {
  const u = await c.env.DB.prepare('SELECT notify_sms, notify_email, notify_push, payout_phone, phone FROM users WHERE id = ?').bind(c.get('user').id).first<any>();
  return c.json({
    notify_sms: !!u?.notify_sms, notify_email: !!u?.notify_email, notify_push: !!u?.notify_push,
    payout_phone: u?.payout_phone ?? null, phone: u?.phone ?? null,
  });
});

growth.put('/me/preferences', requireAuth, async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const sets: string[] = [], args: unknown[] = [];
  for (const k of ['notify_sms', 'notify_email', 'notify_push'] as const) {
    if (typeof b?.[k] === 'boolean') { sets.push(`${k} = ?`); args.push(b[k] ? 1 : 0); }
  }
  if (b && 'payout_phone' in b) {
    if (b.payout_phone === null || b.payout_phone === '') { sets.push('payout_phone = NULL'); }
    else {
      const ph = normalizeKenyanPhone(b.payout_phone);
      if (!ph) return fail(c, 400, 'Enter a valid Kenyan M-Pesa number.');
      sets.push('payout_phone = ?'); args.push(ph);
    }
  }
  if (!sets.length) return fail(c, 400, 'Nothing to change.');
  await c.env.DB.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`).bind(...args, c.get('user').id).run();
  return c.json({ ok: true });
});

growth.post('/devices', requireAuth, async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const token = String(b?.token ?? '');
  if (token.length < 20 || token.length > 4096) return fail(c, 400, 'Bad device token.');
  const platform = ['android', 'ios', 'web'].includes(b?.platform) ? b.platform : 'android';
  await c.env.DB.prepare(
    `INSERT INTO device_tokens (token, user_id, platform, created_at) VALUES (?,?,?,?)
     ON CONFLICT(token) DO UPDATE SET user_id = excluded.user_id, platform = excluded.platform`,
  ).bind(token, c.get('user').id, platform, Date.now()).run();
  return c.json({ ok: true }, 201);
});

growth.post('/devices/remove', requireAuth, async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  await c.env.DB.prepare('DELETE FROM device_tokens WHERE token = ? AND user_id = ?').bind(String(b?.token ?? ''), c.get('user').id).run();
  return c.json({ ok: true });
});

// ================================================================== AI search
type Filters = { q?: string; county?: string; category?: string; min_price?: number; max_price?: number; amenities?: string[]; guests?: number; sort?: string };

const AMENITY_WORDS: Record<string, string[]> = {
  wifi: ['wifi', 'wi-fi', 'internet'], pool: ['pool', 'swimming'], parking: ['parking'], restaurant: ['restaurant'],
  breakfast: ['breakfast'], conference: ['conference', 'meeting room', 'meetings'], accessible: ['wheelchair', 'accessible'],
  pets: ['pet', 'dog'], gym: ['gym', 'fitness'], beach: ['beach', 'beachfront'],
};
const CATEGORY_WORDS: Record<string, string[]> = {
  hotel: ['hotel'], resort: ['resort'], lodge: ['lodge', 'safari camp', 'camp'], guesthouse: ['guesthouse', 'guest house'],
  apartment: ['apartment', 'airbnb', 'flat'], boutique: ['boutique'], homestay: ['homestay', 'home stay'], bnb: ['bnb', 'b&b', 'bed and breakfast'], hostel: ['hostel', 'backpacker'],
};

function money(s: string, k?: string): number {
  const n = Number(s.replace(/[,\s]/g, ''));
  return k && /k/i.test(k) ? n * 1000 : n;
}

function heuristic(query: string, counties: string[], towns: string[]): Filters {
  const t = ` ${query.toLowerCase()} `;
  const f: Filters = {};
  const county = counties.find((x) => t.includes(` ${x.toLowerCase()} `) || t.includes(` ${x.toLowerCase()},`) || t.includes(` ${x.toLowerCase()}.`));
  if (county) f.county = county;
  else {
    const town = towns.find((x) => t.includes(` ${x.toLowerCase()}`));
    if (town) f.q = town;
  }
  for (const [k, words] of Object.entries(CATEGORY_WORDS)) if (words.some((w) => t.includes(w))) { f.category = k; break; }
  const am = Object.entries(AMENITY_WORDS).filter(([, w]) => w.some((x) => t.includes(x))).map(([k]) => k);
  if (am.length) f.amenities = am;
  const under = t.match(/(?:under|below|less than|max(?:imum)?|up to|within|not more than)\s*(?:ksh|kes|sh)?\.?\s*([\d,]+(?:\.\d+)?)\s*(k)?/);
  if (under) f.max_price = Math.round(money(under[1], under[2]));
  const over = t.match(/(?:over|above|more than|at least|min(?:imum)?)\s*(?:ksh|kes|sh)?\.?\s*([\d,]+(?:\.\d+)?)\s*(k)?/);
  if (over) f.min_price = Math.round(money(over[1], over[2]));
  if (/cheap|budget|affordable/.test(t) && !f.max_price) f.sort = 'price_asc';
  if (/luxury|best|top rated|highest rated/.test(t)) f.sort = 'rating';
  const g = t.match(/for\s+(\d{1,2})\s*(?:people|persons|guests|adults|of us|pax)/) ?? t.match(/(\d{1,2})\s*(?:people|persons|guests|adults|pax)/);
  if (g) f.guests = Number(g[1]);
  if (/family/.test(t) && !f.guests) f.guests = 4;
  if (/couple|honeymoon|romantic/.test(t) && !f.guests) f.guests = 2;
  return f;
}

/** Keep only values the app understands, whoever produced them. */
function cleanFilters(raw: any, counties: string[]): Filters {
  const f: Filters = {};
  if (typeof raw?.county === 'string') {
    const m = counties.find((x) => x.toLowerCase() === raw.county.trim().toLowerCase());
    if (m) f.county = m;
  }
  if (typeof raw?.q === 'string' && raw.q.trim().length >= 2 && raw.q.length <= 60) f.q = raw.q.trim();
  if (CATEGORIES.includes(raw?.category)) f.category = raw.category;
  const lo = Number(raw?.min_price), hi = Number(raw?.max_price);
  if (Number.isFinite(lo) && lo > 0 && lo < 1_000_000) f.min_price = Math.round(lo);
  if (Number.isFinite(hi) && hi > 0 && hi < 1_000_000) f.max_price = Math.round(hi);
  if (Array.isArray(raw?.amenities)) {
    const a = [...new Set<string>(raw.amenities.filter((x: unknown) => AMENITIES.includes(x as string)))];
    if (a.length) f.amenities = a;
  }
  const g = Number(raw?.guests);
  if (Number.isInteger(g) && g >= 1 && g <= 30) f.guests = g;
  if (['price_asc', 'price_desc', 'rating'].includes(raw?.sort)) f.sort = raw.sort;
  return f;
}

growth.post('/search/ai', async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const query = String(b?.query ?? '').trim().slice(0, 200);
  if (query.length < 3) return fail(c, 400, 'Tell us what you are looking for.');
  const { results: cs } = await c.env.DB.prepare(`SELECT DISTINCT county FROM properties WHERE status = 'active'`).all<{ county: string }>();
  const { results: ts } = await c.env.DB.prepare(`SELECT DISTINCT town FROM properties WHERE status = 'active'`).all<{ town: string }>();
  const counties = cs.map((x) => x.county), towns = ts.map((x) => x.town);

  let usedAi = false;
  let filters = cleanFilters(heuristic(query, counties, towns), counties);
  if (c.env.AI) {
    try {
      const prompt =
        `Turn a guest's accommodation search into JSON. Reply with JSON only.\n` +
        `Keys (omit what is not asked): county (one of: ${counties.join(', ')}), q (a town or place name), category (one of: ${CATEGORIES.join(', ')}), ` +
        `min_price and max_price (KSh per night, numbers), amenities (array from: ${AMENITIES.join(', ')}), guests (number), sort (price_asc, price_desc or rating).\n` +
        `Search: """${query.replace(/"/g, "'")}"""`;
      const out = await c.env.AI.run('@cf/meta/llama-3.1-8b-instruct', {
        messages: [{ role: 'system', content: 'You convert travel searches in Kenya into JSON filters.' }, { role: 'user', content: prompt }],
        max_tokens: 200,
      });
      const text = String(out?.response ?? '');
      const m = text.match(/\{[\s\S]*\}/);
      if (m) {
        const ai = cleanFilters(JSON.parse(m[0]), counties);
        if (Object.keys(ai).length) { filters = { ...filters, ...ai }; usedAi = true; }
      }
    } catch (e) {
      console.error('ai search failed', e); // fall back to the rule-based reading
    }
  }
  if (!Object.keys(filters).length) filters = { q: query };

  const bits: string[] = [];
  if (filters.category) bits.push(filters.category);
  if (filters.county) bits.push(`in ${filters.county}`);
  else if (filters.q) bits.push(`matching "${filters.q}"`);
  if (filters.max_price) bits.push(`under KSh ${filters.max_price.toLocaleString('en-KE')}`);
  if (filters.min_price) bits.push(`from KSh ${filters.min_price.toLocaleString('en-KE')}`);
  if (filters.guests) bits.push(`for ${filters.guests}`);
  if (filters.amenities?.length) bits.push(`with ${filters.amenities.join(', ')}`);
  return c.json({ filters, summary: bits.length ? `Showing ${bits.join(' ')}` : 'Showing results', used_ai: usedAi });
});

// ================================================================== recommendations
growth.get('/recommendations', async (c) => {
  const userId = await optionalUserId(c);
  const { results } = await c.env.DB.prepare(
    `SELECT p.*, (SELECT MIN(base_price) FROM room_types WHERE property_id = p.id) AS min_price, ${OFFER_PERCENT_SQL} AS offer_percent
     FROM properties p WHERE p.status = 'active' ORDER BY p.featured DESC, p.rating_avg DESC, p.rating_count DESC LIMIT 80`,
  ).all<any>();
  const counties = new Map<string, number>(), cats = new Map<string, number>();
  const seen = new Set<string>();
  let prices: number[] = [];
  if (userId) {
    const { results: hist } = await c.env.DB.prepare(
      `SELECT p.county, p.category, p.id, r.total / MAX(r.nights * r.rooms, 1) AS nightly FROM reservations r JOIN properties p ON p.id = r.property_id
       WHERE r.user_id = ? AND r.status IN ('confirmed','checked_in','checked_out') UNION ALL
       SELECT p.county, p.category, p.id, NULL FROM favorites f JOIN properties p ON p.id = f.property_id WHERE f.user_id = ?`,
    ).bind(userId, userId).all<any>();
    for (const h of hist) {
      counties.set(h.county, (counties.get(h.county) ?? 0) + 1);
      cats.set(h.category, (cats.get(h.category) ?? 0) + 1);
      if (h.nightly) prices.push(h.nightly);
    }
  }
  const typical = prices.length ? prices.reduce((a, b) => a + b, 0) / prices.length : null;
  const scored = results.map((p) => {
    let s = (p.rating_avg ?? 0) + (p.featured ? 0.5 : 0) + (p.offer_percent ? 0.3 : 0);
    s += Math.min(2, (counties.get(p.county) ?? 0) * 0.8) + Math.min(1.5, (cats.get(p.category) ?? 0) * 0.5);
    if (typical && p.min_price) s += Math.abs(p.min_price - typical) / typical < 0.5 ? 0.6 : 0;
    return { p, s };
  }).sort((a, b) => b.s - a.s);
  const personal = counties.size > 0 || cats.size > 0;
  return c.json({ personal, properties: scored.slice(0, 12).map((x) => propertyJson(x.p)) });
});

// ================================================================== calendar sync (iCal)
const icsDate = (d: string) => d.replace(/-/g, '');

/** Public calendar feed that Booking.com, Airbnb, Google Calendar and others can subscribe to. */
growth.get('/ical/:file', async (c) => {
  const token = c.req.param('file')!.replace(/\.ics$/, '');
  if (token.length < 20) return c.text('Not found', 404);
  const db = c.env.DB;
  const rt = await db.prepare('SELECT id, name, property_id FROM room_types WHERE ical_token = ?').bind(token).first<any>();
  const unit = rt ? null : await db.prepare('SELECT id, label, property_id, room_type_id FROM units WHERE ical_token = ?').bind(token).first<any>();
  if (!rt && !unit) return c.text('Not found', 404);
  const rows = rt
    ? (await db.prepare(
        `SELECT id, check_in, check_out FROM reservations WHERE room_type_id = ? AND source = 'app' AND check_out >= ?
           AND (status IN ('confirmed','checked_in') OR (status='awaiting_payment' AND hold_expires_at > ?))`,
      ).bind(rt.id, todayNairobi(), Date.now()).all<any>()).results
    : (await db.prepare(
        `SELECT DISTINCT r.id, r.check_in, r.check_out FROM unit_nights un JOIN reservations r ON r.id = un.reservation_id
         WHERE un.unit_id = ? AND r.source = 'app' AND r.check_out >= ? AND (r.status IN ('confirmed','checked_in') OR (r.status='awaiting_payment' AND r.hold_expires_at > ?))`,
      ).bind(unit.id, todayNairobi(), Date.now()).all<any>()).results;
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const lines = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//KenyaStay//Availability//EN', 'CALSCALE:GREGORIAN', `X-WR-CALNAME:KenyaStay ${rt ? rt.name : unit.label}`];
  for (const r of rows) {
    lines.push('BEGIN:VEVENT', `UID:${r.id}@kenyastay`, `DTSTAMP:${stamp}`,
      `DTSTART;VALUE=DATE:${icsDate(r.check_in)}`, `DTEND;VALUE=DATE:${icsDate(r.check_out)}`, 'SUMMARY:Reserved', 'END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return new Response(lines.join('\r\n') + '\r\n', { headers: { 'Content-Type': 'text/calendar; charset=utf-8', 'Cache-Control': 'max-age=300' } });
});

type IcsEvent = { uid: string; start: string; end: string };

export function parseIcs(text: string): IcsEvent[] {
  const lines = text.replace(/\r/g, '').replace(/\n[ \t]/g, '').split('\n');
  const out: IcsEvent[] = [];
  let cur: Partial<IcsEvent> | null = null;
  const toDate = (v: string): string | null => {
    const m = v.match(/(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})(Z?))?/);
    if (!m) return null;
    let d = `${m[1]}-${m[2]}-${m[3]}`;
    // A UTC time late in the evening is already the next day in Nairobi.
    if (m[7] === 'Z' && Number(m[4]) >= 21) d = addDays(d, 1);
    return isValidDate(d) ? d : null;
  };
  for (const line of lines) {
    if (line === 'BEGIN:VEVENT') cur = {};
    else if (line === 'END:VEVENT') {
      if (cur?.uid && cur.start) {
        const end = cur.end && cur.end > cur.start ? cur.end : addDays(cur.start, 1);
        out.push({ uid: cur.uid, start: cur.start, end });
      }
      cur = null;
    } else if (cur) {
      const i = line.indexOf(':');
      if (i < 0) continue;
      const key = line.slice(0, i).split(';')[0].toUpperCase();
      const val = line.slice(i + 1).trim();
      if (key === 'UID') cur.uid = val.slice(0, 200);
      else if (key === 'DTSTART') cur.start = toDate(val) ?? undefined;
      else if (key === 'DTEND') cur.end = toDate(val) ?? undefined;
    }
  }
  return out;
}

function safeFeedUrl(raw: string): URL | null {
  let u: URL;
  try { u = new URL(raw.replace(/^webcal:/i, 'https:')); } catch { return null; }
  if (u.protocol !== 'https:' || u.username || u.password) return null;
  const h = u.hostname.toLowerCase();
  if (!h.includes('.') || h === 'localhost' || /^[\d.]+$/.test(h) || h.includes(':') || h.endsWith('.local') || h.endsWith('.internal')) return null;
  return u;
}

export async function syncFeed(env: Env, feedId: string): Promise<{ added: number; removed: number; overlaps: number; error?: string }> {
  const db = env.DB;
  const feed = await db.prepare('SELECT * FROM ical_feeds WHERE id = ?').bind(feedId).first<any>();
  if (!feed) return { added: 0, removed: 0, overlaps: 0, error: 'Feed not found.' };
  const finish = (error: string | null) => db.prepare('UPDATE ical_feeds SET last_sync = ?, last_error = ? WHERE id = ?').bind(Date.now(), error, feedId).run();
  try {
    const u = safeFeedUrl(feed.url);
    if (!u) throw new Error('The calendar link is not allowed.');
    const res = await fetch(u.toString(), { redirect: 'manual', headers: { Accept: 'text/calendar' } });
    if (!res.ok) throw new Error(`The calendar link answered with ${res.status}.`);
    const raw = await res.text();
    return await applyIcs(env, feed, raw);
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 200);
    await finish(msg);
    return { added: 0, removed: 0, overlaps: 0, error: msg };
  }
}

/** Turns the events of a calendar file into blocked dates for one feed. Exported so it can be tested without a network. */
export async function applyIcs(env: Env, feed: any, raw: string): Promise<{ added: number; removed: number; overlaps: number; error?: string }> {
  const db = env.DB;
  const feedId = feed.id as string;
  const finish = (error: string | null) => db.prepare('UPDATE ical_feeds SET last_sync = ?, last_error = ? WHERE id = ?').bind(Date.now(), error, feedId).run();
  try {
    if (raw.length > 1_500_000 || !raw.includes('BEGIN:VCALENDAR')) throw new Error('That link is not a calendar.');

    const today = todayNairobi();
    const horizon = addDays(today, 365);
    const events = parseIcs(raw)
      .filter((e) => e.end > today && e.start < horizon && nightsBetween(e.start, e.end) <= 120)
      .slice(0, 500);
    const wanted = new Map(events.map((e) => [e.uid, e]));

    const { results: existing } = await db.prepare('SELECT id, external_uid, check_in, check_out FROM reservations WHERE feed_id = ?').bind(feedId).all<any>();
    const keep = new Set<string>();
    const stmts: D1PreparedStatement[] = [];
    let removed = 0;
    for (const r of existing) {
      const w = wanted.get(r.external_uid);
      if (w && w.start === r.check_in && w.end === r.check_out) keep.add(r.external_uid);
      else {
        stmts.push(db.prepare('DELETE FROM unit_nights WHERE reservation_id = ?').bind(r.id), db.prepare('DELETE FROM reservations WHERE id = ?').bind(r.id));
        removed++;
      }
    }
    const unit = feed.unit_id ? await db.prepare('SELECT id, label FROM units WHERE id = ?').bind(feed.unit_id).first<any>() : null;
    let added = 0, overlaps = 0;
    for (const e of events) {
      if (keep.has(e.uid)) continue;
      // Count dates where the property already has its own booking (a clash the owner must sort out).
      const clash = await db.prepare(
        `SELECT 1 FROM reservations WHERE room_type_id = ? AND source = 'app' AND check_in < ? AND check_out > ?
           AND status IN ('confirmed','checked_in') LIMIT 1`,
      ).bind(feed.room_type_id, e.end, e.start).first();
      if (clash) overlaps++;
      const id = newId();
      stmts.push(db.prepare(
        `INSERT INTO reservations (id, reference, user_id, property_id, room_type_id, check_in, check_out, nights, rooms, guests, total,
           commission_rate, commission_amount, status, hold_expires_at, guest_name, guest_phone, created_at, unit_ids, unit_labels, source, feed_id, external_uid)
         VALUES (?,?,'system-channel',?,?,?,?,?,1,1,0,0,0,'confirmed',NULL,?,'-',?,?,?,'ical',?,?)`,
      ).bind(id, newReference(), feed.property_id, feed.room_type_id, e.start, e.end, nightsBetween(e.start, e.end),
        feed.name, Date.now(), unit ? JSON.stringify([unit.id]) : null, unit ? JSON.stringify([unit.label]) : null, feedId, e.uid));
      if (unit) stmts.push(...lockUnitStatements(db, [unit.id], id, e.start, e.end, true));
      added++;
    }
    for (let i = 0; i < stmts.length; i += 50) await db.batch(stmts.slice(i, i + 50));
    await finish(overlaps ? `${overlaps} blocked period(s) overlap bookings made in KenyaStay. Please check them.` : null);
    return { added, removed, overlaps };
  } catch (e: any) {
    const msg = String(e?.message ?? e).slice(0, 200);
    await finish(msg);
    return { added: 0, removed: 0, overlaps: 0, error: msg };
  }
}

export async function syncDueFeeds(env: Env) {
  const { results } = await env.DB.prepare(
    `SELECT id FROM ical_feeds WHERE last_sync IS NULL OR last_sync < ? ORDER BY COALESCE(last_sync, 0) LIMIT 15`,
  ).bind(Date.now() - 25 * 60_000).all<{ id: string }>();
  for (const f of results) await syncFeed(env, f.id);
}

async function ownedProperty(c: Ctx, id: string) {
  const user = c.get('user');
  const p = await c.env.DB.prepare('SELECT id, owner_id FROM properties WHERE id = ?').bind(id).first<any>();
  return p && (user.role === 'admin' || p.owner_id === user.id) ? p : null;
}

const newToken = () => (newId() + newId()).replace(/-/g, '');

bizGrowth.get('/properties/:id/calendar', async (c) => {
  const p = await ownedProperty(c, c.req.param('id')!);
  if (!p) return fail(c, 404, 'Property not found.');
  const db = c.env.DB;
  const base = c.env.PUBLIC_API_URL.replace(/\/+$/, '');
  await db.prepare(`UPDATE room_types SET ical_token = lower(hex(randomblob(16))) || lower(hex(randomblob(16))) WHERE property_id = ? AND ical_token IS NULL`).bind(p.id).run();
  await db.prepare(`UPDATE units SET ical_token = lower(hex(randomblob(16))) || lower(hex(randomblob(16))) WHERE property_id = ? AND kind = 'unit' AND ical_token IS NULL`).bind(p.id).run();
  const { results: rts } = await db.prepare('SELECT id, name, ical_token FROM room_types WHERE property_id = ? ORDER BY base_price').bind(p.id).all<any>();
  const { results: units } = await db.prepare(`SELECT id, label, room_type_id, ical_token FROM units WHERE property_id = ? AND kind = 'unit' AND active = 1 ORDER BY label`).bind(p.id).all<any>();
  const { results: feeds } = await db.prepare('SELECT id, room_type_id, unit_id, name, url, last_sync, last_error FROM ical_feeds WHERE property_id = ? ORDER BY created_at').bind(p.id).all<any>();
  return c.json({
    room_types: rts.map((r) => ({
      id: r.id, name: r.name, export_url: `${base}/ical/${r.ical_token}.ics`,
      has_plan: units.some((u) => u.room_type_id === r.id),
    })),
    units: units.map((u) => ({ id: u.id, label: u.label, room_type_id: u.room_type_id, export_url: `${base}/ical/${u.ical_token}.ics` })),
    feeds,
  });
});

bizGrowth.post('/properties/:id/feeds', async (c) => {
  const p = await ownedProperty(c, c.req.param('id')!);
  if (!p) return fail(c, 404, 'Property not found.');
  const b = (await c.req.json().catch(() => null)) as any;
  const name = String(b?.name ?? '').trim().slice(0, 40);
  if (name.length < 2) return fail(c, 400, 'Give this calendar a name, for example Booking.com.');
  const url = safeFeedUrl(String(b?.url ?? '').trim());
  if (!url) return fail(c, 400, 'Paste the secure (https) calendar link.');
  const rt = await c.env.DB.prepare('SELECT id FROM room_types WHERE id = ? AND property_id = ?').bind(b?.room_type_id ?? null, p.id).first();
  if (!rt) return fail(c, 400, 'Choose the room type this calendar belongs to.');
  const planned = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM units WHERE room_type_id = ? AND kind = 'unit' AND active = 1`).bind(rt.id).first<{ n: number }>();
  let unitId: string | null = null;
  if ((planned?.n ?? 0) > 0) {
    const u = await c.env.DB.prepare(`SELECT id FROM units WHERE id = ? AND room_type_id = ? AND property_id = ? AND kind='unit' AND active = 1`).bind(b?.unit_id ?? null, rt.id, p.id).first<any>();
    if (!u) return fail(c, 400, 'This room type uses a plan, so choose the exact room this calendar belongs to.');
    unitId = u.id;
  }
  const count = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM ical_feeds WHERE property_id = ?').bind(p.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= 30) return fail(c, 400, 'You can connect up to 30 calendars per property.');
  const id = newId();
  await c.env.DB.prepare('INSERT INTO ical_feeds (id, property_id, room_type_id, unit_id, name, url, created_at) VALUES (?,?,?,?,?,?,?)')
    .bind(id, p.id, rt.id, unitId, name, url.toString(), Date.now()).run();
  const out = await syncFeed(c.env, id);
  return c.json({ id, ...out }, 201);
});

async function ownedFeed(c: Ctx) {
  const f = await c.env.DB.prepare('SELECT id, property_id FROM ical_feeds WHERE id = ?').bind(c.req.param('id')).first<any>();
  return f && (await ownedProperty(c, f.property_id)) ? f : null;
}

bizGrowth.post('/feeds/:id/sync', async (c) => {
  const f = await ownedFeed(c);
  if (!f) return fail(c, 404, 'Calendar not found.');
  return c.json(await syncFeed(c.env, f.id));
});

bizGrowth.delete('/feeds/:id', async (c) => {
  const f = await ownedFeed(c);
  if (!f) return fail(c, 404, 'Calendar not found.');
  await c.env.DB.batch([
    c.env.DB.prepare('DELETE FROM unit_nights WHERE reservation_id IN (SELECT id FROM reservations WHERE feed_id = ?)').bind(f.id),
    c.env.DB.prepare('DELETE FROM reservations WHERE feed_id = ?').bind(f.id),
    c.env.DB.prepare('DELETE FROM ical_feeds WHERE id = ?').bind(f.id),
  ]);
  return c.json({ ok: true });
});

// ================================================================== payouts and refunds
bizGrowth.get('/payouts', async (c) => {
  const user = c.get('user');
  const owed = await owedTo(c.env, user.id);
  const { results } = await c.env.DB.prepare('SELECT id, amount, bookings, status, note, created_at, paid_at FROM payouts WHERE owner_id = ? ORDER BY created_at DESC LIMIT 50').bind(user.id).all<any>();
  const u = await c.env.DB.prepare('SELECT phone, payout_phone FROM users WHERE id = ?').bind(user.id).first<any>();
  const upcoming = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(r.total - r.commission_amount),0) AS amount FROM reservations r JOIN properties p ON p.id = r.property_id
     WHERE p.owner_id = ? AND r.source = 'app' AND r.status = 'confirmed' AND r.payout_id IS NULL`,
  ).bind(user.id).first<any>();
  return c.json({ owed, upcoming: { bookings: upcoming?.n ?? 0, amount: upcoming?.amount ?? 0 }, payout_phone: u?.payout_phone ?? u?.phone ?? null, payouts: results });
});

adminGrowth.get('/payouts', async (c) => {
  const { results: owners } = await c.env.DB.prepare(
    `SELECT u.id, u.full_name, u.phone, u.payout_phone,
            COUNT(r.id) AS bookings, COALESCE(SUM(r.total - r.commission_amount),0) AS amount
     FROM reservations r JOIN properties p ON p.id = r.property_id JOIN users u ON u.id = p.owner_id
     WHERE r.source = 'app' AND r.status IN ('checked_in','checked_out') AND r.payout_id IS NULL
     GROUP BY u.id HAVING amount > 0 ORDER BY amount DESC LIMIT 100`,
  ).all<any>();
  const { results: recent } = await c.env.DB.prepare(
    `SELECT po.id, po.amount, po.bookings, po.status, po.note, po.created_at, po.paid_at, u.full_name AS owner
     FROM payouts po JOIN users u ON u.id = po.owner_id ORDER BY po.created_at DESC LIMIT 50`,
  ).all<any>();
  return c.json({ owed: owners, recent });
});

adminGrowth.post('/owners/:id/payout', async (c) => {
  const out = await startPayout(c.env, c.req.param('id')!, c.get('user').id);
  if (!out.ok) return fail(c, 400, out.error);
  return c.json({ ok: true, amount: out.amount });
});

/** Send a refund through M-Pesa instead of doing it by hand. */
adminGrowth.post('/reservations/:id/refund-mpesa', async (c) => {
  const out = await startRefund(c.env, c.req.param('id')!, c.get('user').id);
  if (!out.ok) return fail(c, 400, out.error);
  const r = await c.env.DB.prepare('SELECT status FROM reservations WHERE id = ?').bind(c.req.param('id')).first<any>();
  return c.json({ ok: true, status: r?.status });
});

/** Daraja B2C results. The URL carries a secret token because Daraja does not sign callbacks. */
growth.post('/mpesa/b2c/:kind', async (c) => {
  const expected = c.env.MPESA_CALLBACK_TOKEN ?? '';
  if (c.env.MPESA_ENV !== 'mock' && (!expected || !safeEqual(c.req.query('token') ?? '', expected))) {
    return c.json({ ResultCode: 1, ResultDesc: 'Rejected' }, 403);
  }
  const body = await c.req.json().catch(() => null);
  const parsed = parseB2cResult(body);
  if (parsed && c.req.param('kind') === 'result') await applyDisbursementResult(c.env, parsed);
  // A timeout means Daraja could not say. We keep the disbursement pending so an admin can check the portal.
  return c.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

// ================================================================== corporate accounts and quotes
growth.post('/companies', requireAuth, async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const name = String(b?.name ?? '').trim();
  const email = String(b?.billing_email ?? '').trim().toLowerCase();
  const pin = b?.kra_pin ? String(b.kra_pin).trim().toUpperCase() : null;
  const phone = b?.phone ? normalizeKenyanPhone(b.phone) : null;
  if (name.length < 2 || name.length > 100) return fail(c, 400, 'Enter the company name.');
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(c, 400, 'Enter a valid billing email.');
  if (pin && !/^[AP]\d{9}[A-Z]$/.test(pin)) return fail(c, 400, 'A KRA PIN looks like A123456789B.');
  if (b?.phone && !phone) return fail(c, 400, 'Enter a valid Kenyan phone number.');
  const mine = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM companies WHERE user_id = ?').bind(c.get('user').id).first<{ n: number }>();
  if ((mine?.n ?? 0) >= 3) return fail(c, 400, 'You can register up to 3 companies.');
  const id = newId();
  await c.env.DB.prepare('INSERT INTO companies (id, user_id, name, kra_pin, billing_email, phone, status, created_at) VALUES (?,?,?,?,?,?,?,?)')
    .bind(id, c.get('user').id, name, pin, email, phone, 'pending', Date.now()).run();
  await notifyAdmins(c.env.DB, 'company_new', 'New company to approve', `${name} asked for a corporate account.`, { company_id: id });
  return c.json({ id }, 201);
});

growth.get('/companies/mine', requireAuth, async (c) => {
  const { results } = await c.env.DB.prepare('SELECT id, name, kra_pin, billing_email, phone, status FROM companies WHERE user_id = ? ORDER BY created_at DESC').bind(c.get('user').id).all<any>();
  for (const co of results) Object.assign(co, await docsFor(c.env.DB, 'company', co.id));
  return c.json({ companies: results });
});

const quoteSelect = `SELECT q.*, p.name AS property_name, p.town, p.county, p.image_url, co.name AS company_name, co.billing_email, co.phone AS company_phone, u.full_name AS requester
  FROM quote_requests q JOIN properties p ON p.id = q.property_id JOIN companies co ON co.id = q.company_id JOIN users u ON u.id = q.user_id`;

const quoteJson = (q: any, forOwner = false) => ({
  id: q.id, status: q.status, property_id: q.property_id, property_name: q.property_name, town: q.town, county: q.county,
  company_name: q.company_name, check_in: q.check_in, check_out: q.check_out, nights: nightsBetween(q.check_in, q.check_out),
  rooms: q.rooms, guests: q.guests, notes: q.notes, quote_amount: q.quote_amount, quote_note: q.quote_note, created_at: q.created_at,
  ...(forOwner ? { requester: q.requester, billing_email: q.billing_email, company_phone: q.company_phone } : {}),
});

growth.post('/quotes', requireAuth, async (c) => {
  const user = c.get('user');
  const b = (await c.req.json().catch(() => null)) as any;
  const ci = b?.check_in, co = b?.check_out;
  const rooms = Number(b?.rooms), guests = Number(b?.guests);
  if (!isValidDate(ci) || !isValidDate(co) || co <= ci || ci < todayNairobi()) return fail(c, 400, 'Choose valid future dates.');
  if (nightsBetween(ci, co) > 180) return fail(c, 400, 'Quotes can cover up to 180 nights.');
  if (!Number.isInteger(rooms) || rooms < 1 || rooms > 200) return fail(c, 400, 'Enter how many rooms you need.');
  if (!Number.isInteger(guests) || guests < 1 || guests > 1000) return fail(c, 400, 'Enter the number of guests.');
  const company = await c.env.DB.prepare('SELECT id, name, status FROM companies WHERE id = ? AND user_id = ?').bind(b?.company_id ?? null, user.id).first<any>();
  if (!company) return fail(c, 400, 'Choose one of your companies.');
  if (company.status !== 'approved') return fail(c, 403, 'Your company account is still waiting for approval.');
  const prop = await c.env.DB.prepare(`SELECT id, name, owner_id FROM properties WHERE id = ? AND status = 'active'`).bind(b?.property_id ?? null).first<any>();
  if (!prop) return fail(c, 404, 'Property not found.');
  const open = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM quote_requests WHERE user_id = ? AND status IN ('new','quoted')`).bind(user.id).first<{ n: number }>();
  if ((open?.n ?? 0) >= 10) return fail(c, 429, 'You have many open requests. Wait for some replies first.');
  const id = newId(), now = Date.now();
  const notes = b?.notes ? String(b.notes).slice(0, 600) : null;
  await c.env.DB.prepare(
    `INSERT INTO quote_requests (id, company_id, user_id, property_id, check_in, check_out, rooms, guests, notes, status, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,'new',?,?)`,
  ).bind(id, company.id, user.id, prop.id, ci, co, rooms, guests, notes, now, now).run();
  const msg = `${company.name} asks for ${rooms} room(s), ${ci} to ${co}, ${guests} guests.`;
  if (prop.owner_id) await notify(c.env.DB, prop.owner_id, 'quote_new', 'New corporate request', msg, { quote_id: id });
  else await notifyAdmins(c.env.DB, 'quote_new', 'New corporate request', `${prop.name}: ${msg}`, { quote_id: id });
  return c.json({ id }, 201);
});

growth.get('/quotes', requireAuth, async (c) => {
  const { results } = await c.env.DB.prepare(`${quoteSelect} WHERE q.user_id = ? ORDER BY q.created_at DESC LIMIT 100`).bind(c.get('user').id).all<any>();
  return c.json({ quotes: results.map((q) => quoteJson(q)) });
});

async function myQuote(c: Ctx) {
  return c.env.DB.prepare(`${quoteSelect} WHERE q.id = ? AND q.user_id = ?`).bind(c.req.param('id'), c.get('user').id).first<any>();
}

async function setQuoteStatus(c: Ctx, from: string[], to: string, who: 'guest' | 'owner') {
  const res = await c.env.DB.prepare(`UPDATE quote_requests SET status = ?, updated_at = ? WHERE id = ? AND status IN (${from.map(() => '?').join(',')})`)
    .bind(to, Date.now(), c.req.param('id'), ...from).run();
  return res.meta.changes > 0;
}

growth.post('/quotes/:id/accept', requireAuth, async (c) => {
  const q = await myQuote(c);
  if (!q) return fail(c, 404, 'Request not found.');
  if (!(await setQuoteStatus(c, ['quoted'], 'accepted', 'guest'))) return fail(c, 409, 'There is no quote to accept.');
  const owner = (await c.env.DB.prepare('SELECT owner_id FROM properties WHERE id = ?').bind(q.property_id).first<any>())?.owner_id;
  if (owner) await notify(c.env.DB, owner, 'quote_accepted', 'Quote accepted', `${q.company_name} accepted your quote of KSh ${Number(q.quote_amount).toLocaleString('en-KE')}.`, { quote_id: q.id });
  return c.json({ status: 'accepted' });
});

growth.post('/quotes/:id/withdraw', requireAuth, async (c) => {
  const q = await myQuote(c);
  if (!q) return fail(c, 404, 'Request not found.');
  if (!(await setQuoteStatus(c, ['new', 'quoted'], 'withdrawn', 'guest'))) return fail(c, 409, 'This request is already closed.');
  return c.json({ status: 'withdrawn' });
});

bizGrowth.get('/quotes', async (c) => {
  const user = c.get('user');
  const where = user.role === 'admin' ? '' : 'WHERE p.owner_id = ?';
  const stmt = c.env.DB.prepare(`${quoteSelect} ${where} ORDER BY (q.status = 'new') DESC, q.created_at DESC LIMIT 100`);
  const { results } = await (where ? stmt.bind(user.id) : stmt).all<any>();
  return c.json({ quotes: results.map((q) => quoteJson(q, true)) });
});

async function ownerQuote(c: Ctx) {
  const q = await c.env.DB.prepare(`${quoteSelect} WHERE q.id = ?`).bind(c.req.param('id')).first<any>();
  if (!q || !(await ownedProperty(c, q.property_id))) return null;
  return q;
}

bizGrowth.post('/quotes/:id/send', async (c) => {
  const q = await ownerQuote(c);
  if (!q) return fail(c, 404, 'Request not found.');
  const b = (await c.req.json().catch(() => null)) as any;
  const amount = Number(b?.amount);
  if (!Number.isInteger(amount) || amount < 100 || amount > 100_000_000) return fail(c, 400, 'Enter the total price in KSh.');
  const note = b?.note ? String(b.note).slice(0, 600) : null;
  const res = await c.env.DB.prepare(`UPDATE quote_requests SET status='quoted', quote_amount=?, quote_note=?, updated_at=? WHERE id=? AND status IN ('new','quoted')`)
    .bind(amount, note, Date.now(), q.id).run();
  if (!res.meta.changes) return fail(c, 409, 'This request is already closed.');
  await notify(c.env.DB, q.user_id, 'quote_ready', 'Your quote is ready', `${q.property_name} quoted KSh ${amount.toLocaleString('en-KE')} for ${q.rooms} room(s).`, { quote_id: q.id });
  return c.json({ status: 'quoted' });
});

bizGrowth.post('/quotes/:id/decline', async (c) => {
  const q = await ownerQuote(c);
  if (!q) return fail(c, 404, 'Request not found.');
  if (!(await setQuoteStatus(c, ['new', 'quoted'], 'declined', 'owner'))) return fail(c, 409, 'This request is already closed.');
  await notify(c.env.DB, q.user_id, 'quote_ready', 'Request declined', `${q.property_name} cannot take this request. You can try another property.`, { quote_id: q.id });
  return c.json({ status: 'declined' });
});

adminGrowth.get('/companies', async (c) => {
  const status = c.req.query('status');
  const where = ['pending', 'approved', 'rejected'].includes(status ?? '') ? 'WHERE co.status = ?' : '';
  const stmt = c.env.DB.prepare(`SELECT co.*, u.full_name AS owner, u.email FROM companies co JOIN users u ON u.id = co.user_id ${where} ORDER BY (co.status='pending') DESC, co.created_at DESC LIMIT 100`);
  const { results } = await (where ? stmt.bind(status) : stmt).all<any>();
  for (const co of results) Object.assign(co, await docsFor(c.env.DB, 'company', co.id));
  return c.json({ companies: results });
});

adminGrowth.post('/companies/:id/review', async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const approve = b?.approve === true;
  const co = await c.env.DB.prepare('SELECT id, user_id, name FROM companies WHERE id = ?').bind(c.req.param('id')).first<any>();
  if (!co) return fail(c, 404, 'Company not found.');
  if (approve) {
    const { missing } = await docsFor(c.env.DB, 'company', co.id);
    if (missing.length) return fail(c, 400, `Documents missing: ${missing.map((k) => KIND_LABEL[k]).join(', ')}. Ask the company to upload them first.`);
  }
  await c.env.DB.prepare('UPDATE companies SET status = ? WHERE id = ?').bind(approve ? 'approved' : 'rejected', co.id).run();
  await audit(c.env.DB, c.get('user').id, approve ? 'company.approve' : 'company.reject', 'company', co.id, {}).run();
  await notify(c.env.DB, co.user_id, 'company_review', approve ? 'Company approved' : 'Company not approved',
    approve ? `${co.name} can now ask for group quotes.` : `${co.name} was not approved. Contact support for help.`, { company_id: co.id });
  return c.json({ status: approve ? 'approved' : 'rejected' });
});
