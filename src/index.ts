import { Hono } from 'hono';
import { cors } from 'hono/cors';
import {
  AppEnv,
  Env,
  addDays,
  hashPassword,
  isValidDate,
  newId,
  newReference,
  nightsBetween,
  normalizeKenyanPhone,
  overlapsFor,
  parseJson,
  priceForStay,
  safeEqual,
  signJwt,
  todayNairobi,
  unitsFree,
} from './lib';
import { parseCallback, stkPush } from './mpesa';
import { growth, bizGrowth, adminGrowth, syncDueFeeds } from './growth';
import { adminDocuments, documents } from './documents';
import { roles, adminRoles, accountInfo } from './roles';
import { startRefund } from './money';
import {
  OFFER_PERCENT_SQL,
  RESERVATION_SELECT,
  audit,
  fail,
  notify,
  optionalUserId,
  ownerIdOf,
  propertyJson,
  requireAuth,
  reservationJson,
  setChannelEnv,
} from './shared';
import { business } from './business';
import { admin } from './admin';
import { social } from './social';
import { cleanupStaleLocks, layoutPublic, looksLikeImage, lockUnitStatements, releaseUnits, takenUnits } from './layout';

const app = new Hono<AppEnv>();
app.use('*', cors({ origin: '*', allowHeaders: ['Authorization', 'Content-Type'] }));
// Lets notify() also send push, SMS and email.
app.use('*', async (c, next) => {
  let ctx: { waitUntil(p: Promise<unknown>): void } | null = null;
  try { ctx = c.executionCtx; } catch { ctx = null; }
  setChannelEnv(c.env, ctx);
  await next();
});

// Photo links are stored with whatever PUBLIC_API_URL was set to at upload time (often localhost in dev).
// Rewrite them to the address this request actually came in on, so phones can always load them.
app.use('*', async (c, next) => {
  await next();
  const type = c.res.headers.get('Content-Type') ?? '';
  if (!type.includes('application/json')) return;
  const text = await c.res.text();
  if (!text.includes('/media/')) {
    c.res = new Response(text, { status: c.res.status, headers: c.res.headers });
    return;
  }
  const origin = new URL(c.req.url).origin;
  const headers = new Headers(c.res.headers);
  headers.delete('Content-Length');
  c.res = new Response(text.replace(/https?:\/\/[^"\s\\]*?\/media\//g, `${origin}/media/`), { status: c.res.status, headers });
});

const CANCEL_POLICY = 'Free cancellation up to 48 hours before check-in.';

// ------------------------------------------------------------------ helpers
async function loadReservation(env: Env, id: string, userId: string) {
  const row = await env.DB.prepare(`${RESERVATION_SELECT} WHERE r.id = ? AND r.user_id = ?`).bind(id, userId).first<any>();
  if (!row) return null;
  // Lazily expire abandoned holds (keep waiting if an STK prompt was sent in the last 5 minutes).
  if (row.status === 'awaiting_payment' && row.hold_expires_at < Date.now()) {
    const recentPending = await env.DB.prepare(
      `SELECT 1 FROM payments WHERE reservation_id = ? AND status = 'pending' AND created_at > ?`,
    ).bind(id, Date.now() - 5 * 60_000).first();
    if (!recentPending) {
      await env.DB.batch([
        env.DB.prepare(`UPDATE reservations SET status = 'expired' WHERE id = ? AND status = 'awaiting_payment'`).bind(id),
        releaseUnits(env.DB, id),
      ]);
      row.status = 'expired';
    }
  }
  return row;
}

/** Best active offer whose validity window contains the check-in date. */
async function offerFor(db: D1Database, propertyId: string, checkIn: string) {
  return db
    .prepare(
      `SELECT id, title, discount_percent FROM offers
       WHERE property_id = ? AND active = 1 AND valid_from <= ? AND valid_to >= ?
       ORDER BY discount_percent DESC LIMIT 1`,
    )
    .bind(propertyId, checkIn, checkIn)
    .first<{ id: string; title: string; discount_percent: number }>();
}

// ------------------------------------------------------------------ health
app.get('/', (c) => c.json({ service: 'KenyaStay API', status: 'ok', mpesa: c.env.MPESA_ENV }));

// ------------------------------------------------------------------ auth
app.post('/auth/register', async (c) => {
  const body = await c.req.json().catch(() => null) as any;
  const email = String(body?.email ?? '').trim().toLowerCase();
  const fullName = String(body?.full_name ?? '').trim();
  const password = String(body?.password ?? '');
  const phone = body?.phone ? normalizeKenyanPhone(body.phone) : null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return fail(c, 400, 'Enter a valid email address.');
  if (fullName.length < 2) return fail(c, 400, 'Enter your full name.');
  if (password.length < 8) return fail(c, 400, 'Password must be at least 8 characters.');
  if (body?.phone && !phone) return fail(c, 400, 'Enter a valid Kenyan phone number.');

  const exists = await c.env.DB.prepare('SELECT 1 FROM users WHERE email = ?').bind(email).first();
  if (exists) return fail(c, 409, 'An account with this email already exists.');

  const { hash, salt } = await hashPassword(password);
  const id = newId();
  await c.env.DB.prepare(
    `INSERT INTO users (id, email, phone, full_name, password_hash, salt, role, created_at) VALUES (?,?,?,?,?,?, 'traveller', ?)`,
  ).bind(id, email, phone, fullName, hash, salt, Date.now()).run();

  const token = await signJwt({ sub: id, role: 'traveller' }, c.env.JWT_SECRET);
  return c.json({ token, user: { id, email, full_name: fullName, phone, role: 'traveller' } }, 201);
});

app.post('/auth/login', async (c) => {
  const body = await c.req.json().catch(() => null) as any;
  const email = String(body?.email ?? '').trim().toLowerCase();
  const password = String(body?.password ?? '');
  const user = await c.env.DB.prepare('SELECT * FROM users WHERE email = ?').bind(email).first<any>();
  // Same response for unknown email and wrong password.
  const invalid = () => fail(c, 401, 'Incorrect email or password.');
  if (!user) return invalid();
  const { hash } = await hashPassword(password, user.salt);
  if (!safeEqual(hash, user.password_hash)) return invalid();
  const token = await signJwt({ sub: user.id, role: user.role }, c.env.JWT_SECRET);
  return c.json({ token, user: { id: user.id, email: user.email, full_name: user.full_name, phone: user.phone, role: user.role, ...(await accountInfo(c.env.DB, user)) } });
});

app.get('/me', requireAuth, async (c) => {
  const u = await c.env.DB.prepare('SELECT id, email, full_name, phone, role FROM users WHERE id = ?').bind(c.get('user').id).first();
  if (!u) return fail(c, 404, 'Account not found.');
  return c.json({ user: { ...(u as any), ...(await accountInfo(c.env.DB, u as any)) } });
});

// ------------------------------------------------------------------ discovery
app.get('/destinations', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.county, COUNT(*) AS properties, MIN((SELECT MIN(base_price) FROM room_types WHERE property_id = p.id)) AS from_price,
            COALESCE(d.image_url, (SELECT image_url FROM properties q WHERE q.county = p.county AND q.status = 'active' AND q.image_url IS NOT NULL
                                   ORDER BY q.featured DESC, q.rating_avg DESC LIMIT 1)) AS image_url,
            d.caption AS caption
     FROM properties p LEFT JOIN destination_images d ON d.county = p.county
     WHERE p.status = 'active' GROUP BY p.county ORDER BY properties DESC`,
  ).all();
  return c.json({ destinations: results });
});

app.get('/properties', async (c) => {
  const q = c.req.query();
  const where: string[] = [`p.status = 'active'`];
  const args: unknown[] = [];

  if (q.q) {
    const like = `%${q.q.trim()}%`;
    where.push('(p.name LIKE ? OR p.town LIKE ? OR p.county LIKE ? OR p.description LIKE ?)');
    args.push(like, like, like, like);
  }
  if (q.county) { where.push('p.county = ?'); args.push(q.county); }
  if (q.category) { where.push('p.category = ?'); args.push(q.category); }
  if (q.featured === '1') where.push('p.featured = 1');
  if (q.min_rating) { where.push('p.rating_avg >= ?'); args.push(Number(q.min_rating) || 0); }
  if (q.min_price) { where.push('(SELECT MIN(base_price) FROM room_types WHERE property_id = p.id) >= ?'); args.push(Number(q.min_price) || 0); }
  if (q.max_price) { where.push('(SELECT MIN(base_price) FROM room_types WHERE property_id = p.id) <= ?'); args.push(Number(q.max_price) || 0); }
  for (const amenity of (q.amenities ?? '').split(',').filter(Boolean)) {
    where.push('p.amenities LIKE ?');
    args.push(`%"${amenity.replace(/[^a-z_]/g, '')}"%`);
  }

  const order = {
    price_asc: 'min_price ASC',
    price_desc: 'min_price DESC',
    rating: 'p.rating_avg DESC, p.rating_count DESC',
  }[q.sort ?? ''] ?? 'p.featured DESC, p.rating_avg DESC, p.rating_count DESC';

  const { results } = await c.env.DB.prepare(
    `SELECT p.*, (SELECT MIN(base_price) FROM room_types WHERE property_id = p.id) AS min_price,
            ${OFFER_PERCENT_SQL} AS offer_percent
     FROM properties p WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 60`,
  ).bind(...args).all<any>();

  let items = results;
  const ci = q.check_in, co = q.check_out;
  if (ci && co) {
    if (!isValidDate(ci) || !isValidDate(co) || co <= ci) return fail(c, 400, 'Choose valid check-in and check-out dates.');
    const rooms = Math.max(1, Number(q.rooms) || 1);
    const ids = items.map((p) => p.id);
    if (ids.length) {
      const ph = ids.map(() => '?').join(',');
      const { results: rts } = await c.env.DB.prepare(
        `SELECT id, property_id, units, capacity FROM room_types WHERE property_id IN (${ph})`,
      ).bind(...ids).all<any>();
      const overlaps = await overlapsFor(c.env.DB, rts.map((r) => r.id), ci, co);
      const guests = Math.max(1, Number(q.guests) || 1);
      const available = new Set<string>();
      for (const rt of rts) {
        if (unitsFree(rt.units, overlaps.get(rt.id) ?? [], ci, co) >= rooms && rt.capacity * rooms >= guests) available.add(rt.property_id);
      }
      items = items.filter((p) => available.has(p.id));
    }
  }
  return c.json({ properties: items.map(propertyJson) });
});

app.get('/properties/:id', async (c) => {
  const id = c.req.param('id');
  const p = await c.env.DB.prepare(
    `SELECT p.*, (SELECT MIN(base_price) FROM room_types WHERE property_id = p.id) AS min_price,
            ${OFFER_PERCENT_SQL} AS offer_percent
     FROM properties p WHERE p.id = ? AND p.status = 'active'`,
  ).bind(id).first<any>();
  if (!p) return fail(c, 404, 'Property not found.');

  const { results: rts } = await c.env.DB.prepare('SELECT * FROM room_types WHERE property_id = ? ORDER BY base_price').bind(id).all<any>();
  const ci = c.req.query('check_in'), co = c.req.query('check_out');
  const hasDates = !!(ci && co && isValidDate(ci) && isValidDate(co) && co > ci);
  const overlaps = hasDates ? await overlapsFor(c.env.DB, rts.map((r) => r.id), ci!, co!) : new Map();

  const offer = hasDates ? await offerFor(c.env.DB, id, ci!) : null;
  const { results: planned } = await c.env.DB.prepare(
    `SELECT DISTINCT room_type_id FROM units WHERE property_id = ? AND kind = 'unit' AND active = 1`,
  ).bind(id).all<{ room_type_id: string }>();
  const plannedIds = new Set(planned.map((r) => r.room_type_id));
  const { results: floorRows } = await c.env.DB.prepare(
    `SELECT u.room_type_id, f.name AS floor_name, f.sort, COUNT(*) AS n
     FROM units u JOIN floors f ON f.id = u.floor_id
     WHERE u.property_id = ? AND u.kind = 'unit' AND u.active = 1
     GROUP BY u.room_type_id, f.id ORDER BY f.sort`,
  ).bind(id).all<{ room_type_id: string; floor_name: string; n: number }>();
  const { results: deltaRows } = await c.env.DB.prepare(
    `SELECT room_type_id, MIN(price_delta) AS lo, MAX(price_delta) AS hi FROM units WHERE property_id = ? AND kind = 'unit' AND active = 1 GROUP BY room_type_id`,
  ).bind(id).all<{ room_type_id: string; lo: number; hi: number }>();
  const rooms = rts.map((rt) => {
    const dl = deltaRows.find((d) => d.room_type_id === rt.id);
    const free = hasDates ? unitsFree(rt.units, overlaps.get(rt.id) ?? [], ci!, co!) : rt.units;
    const quote = hasDates ? priceForStay(rt, ci!, co!) : null;
    const discount = quote && offer ? Math.round((quote.total * offer.discount_percent) / 100) : 0;
    return {
      id: rt.id,
      name: rt.name,
      description: rt.description,
      capacity: rt.capacity,
      base_price: rt.base_price,
      weekend_price: rt.weekend_price,
      amenities: parseJson<string[]>(rt.amenities, []),
      image_url: rt.image_url,
      images: parseJson<string[]>(rt.images, []),
      price_min: Math.max(0, rt.base_price + (dl?.lo ?? 0)),
      price_max: Math.max(rt.base_price, rt.weekend_price ?? 0) + Math.max(0, dl?.hi ?? 0),
      floors: floorRows.filter((f) => f.room_type_id === rt.id).map((f) => ({ name: f.floor_name, rooms: f.n })),
      units_total: rt.units,
      available: free,
      has_plan: plannedIds.has(rt.id),
      stay_total: quote ? quote.total - discount : null,
      original_total: quote && discount > 0 ? quote.total : null,
      nights: hasDates ? nightsBetween(ci!, co!) : null,
    };
  });

  const { results: offers } = await c.env.DB.prepare(
    `SELECT id, title, description, discount_percent, valid_from, valid_to FROM offers
     WHERE property_id = ? AND active = 1 AND valid_to >= date('now','+3 hours') ORDER BY discount_percent DESC`,
  ).bind(id).all<any>();

  const { results: reviews } = await c.env.DB.prepare(
    `SELECT v.rating, v.comment, v.created_at, v.reply, v.reply_at, u.full_name FROM reviews v JOIN users u ON u.id = v.user_id
     WHERE v.property_id = ? ORDER BY v.created_at DESC LIMIT 10`,
  ).bind(id).all<any>();

  const userId = await optionalUserId(c);
  const fav = userId
    ? await c.env.DB.prepare('SELECT 1 FROM favorites WHERE user_id = ? AND property_id = ?').bind(userId, id).first()
    : null;

  return c.json({
    property: propertyJson(p),
    cancellation_policy: CANCEL_POLICY,
    rooms,
    reviews: reviews.map((r) => ({
      rating: r.rating,
      comment: r.comment,
      created_at: r.created_at,
      author: String(r.full_name).split(' ')[0], // first name only
      reply: r.reply ?? null,
    })),
    offers,
    applied_offer: offer ? { id: offer.id, title: offer.title, discount_percent: offer.discount_percent } : null,
    is_favorite: !!fav,
  });
});

// ------------------------------------------------------------------ favorites
app.get('/favorites', requireAuth, async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.*, (SELECT MIN(base_price) FROM room_types WHERE property_id = p.id) AS min_price,
            ${OFFER_PERCENT_SQL} AS offer_percent
     FROM favorites f JOIN properties p ON p.id = f.property_id
     WHERE f.user_id = ? AND p.status = 'active' ORDER BY f.created_at DESC`,
  ).bind(c.get('user').id).all();
  return c.json({ properties: results.map(propertyJson) });
});

app.put('/favorites/:id', requireAuth, async (c) => {
  const exists = await c.env.DB.prepare('SELECT 1 FROM properties WHERE id = ?').bind(c.req.param('id')).first();
  if (!exists) return fail(c, 404, 'Property not found.');
  await c.env.DB.prepare('INSERT OR IGNORE INTO favorites (user_id, property_id, created_at) VALUES (?,?,?)')
    .bind(c.get('user').id, c.req.param('id'), Date.now()).run();
  return c.json({ ok: true });
});

app.delete('/favorites/:id', requireAuth, async (c) => {
  await c.env.DB.prepare('DELETE FROM favorites WHERE user_id = ? AND property_id = ?').bind(c.get('user').id, c.req.param('id')).run();
  return c.json({ ok: true });
});

// ------------------------------------------------------------------ reservations
app.post('/reservations', requireAuth, async (c) => {
  const user = c.get('user');
  const b = await c.req.json().catch(() => null) as any;
  const ci = b?.check_in, co = b?.check_out;
  let rooms = Number(b?.rooms ?? 1);
  const guests = Number(b?.guests ?? 1);
  const guestName = String(b?.guest_name ?? '').trim();
  const guestPhone = normalizeKenyanPhone(b?.guest_phone ?? '');
  const requests = b?.special_requests ? String(b.special_requests).slice(0, 500) : null;

  if (!isValidDate(ci) || !isValidDate(co) || co <= ci) return fail(c, 400, 'Choose valid check-in and check-out dates.');
  if (ci < todayNairobi()) return fail(c, 400, 'Check-in cannot be in the past.');
  const nights = nightsBetween(ci, co);
  if (nights > 30) return fail(c, 400, 'Stays are limited to 30 nights online.');
  if (!Number.isInteger(rooms) || rooms < 1 || rooms > 10) return fail(c, 400, 'Choose between 1 and 10 rooms.');
  if (!Number.isInteger(guests) || guests < 1) return fail(c, 400, 'Enter the number of guests.');
  if (guestName.length < 2) return fail(c, 400, 'Enter the guest name.');
  if (!guestPhone) return fail(c, 400, 'Enter a valid Kenyan phone number.');

  const rt = await c.env.DB.prepare(
    `SELECT rt.*, p.status AS property_status FROM room_types rt JOIN properties p ON p.id = rt.property_id WHERE rt.id = ?`,
  ).bind(b?.room_type_id).first<any>();
  if (!rt || rt.property_status !== 'active') return fail(c, 404, 'Room not found.');

  // Rooms drawn on the property's plan are booked one by one: the guest picks the exact rooms.
  const planned = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM units WHERE room_type_id = ? AND kind = 'unit' AND active = 1`,
  ).bind(rt.id).first<{ n: number }>();
  const unitIds: string[] = Array.isArray(b?.unit_ids) ? [...new Set<string>(b.unit_ids.map((x: unknown) => String(x)))] : [];
  let unitLabels: string[] = [];
  let unitDeltas: number[] = [];
  if ((planned?.n ?? 0) > 0) {
    if (unitIds.length < 1) return fail(c, 400, 'Choose your room on the plan.');
    if (unitIds.length > 10) return fail(c, 400, 'Choose between 1 and 10 rooms.');
    const { results: found } = await c.env.DB.prepare(
      `SELECT id, label, price_delta FROM units WHERE id IN (${unitIds.map(() => '?').join(',')}) AND room_type_id = ? AND kind = 'unit' AND active = 1`,
    ).bind(...unitIds, rt.id).all<{ id: string; label: string; price_delta: number }>();
    if (found.length !== unitIds.length) return fail(c, 400, 'One of those rooms is not available to book. Reload the plan.');
    unitLabels = unitIds.map((u) => found.find((f) => f.id === u)!.label);
    unitDeltas = unitIds.map((u) => found.find((f) => f.id === u)!.price_delta ?? 0);
    rooms = unitIds.length;
  } else if (unitIds.length) {
    return fail(c, 400, 'This room type has no plan.');
  }
  if (rt.capacity * rooms < guests) return fail(c, 400, `This room sleeps ${rt.capacity}. Add another room or choose a bigger type.`);

  const now = Date.now();
  const activeHolds = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM reservations WHERE user_id = ? AND status = 'awaiting_payment' AND hold_expires_at > ?`,
  ).bind(user.id, now).first<{ n: number }>();
  if ((activeHolds?.n ?? 0) >= 3) return fail(c, 429, 'You have several unpaid bookings. Complete or cancel them first.');

  const { total: perRoomGross } = priceForStay(rt, ci, co);
  const offer = await offerFor(c.env.DB, rt.property_id, ci);
  // Each room costs the room-type price plus its own adjustment (for example +500 a night for a sea view).
  const grossPerRoom = unitIds.length ? unitDeltas.map((d) => Math.max(0, perRoomGross + d * nights)) : Array<number>(rooms).fill(perRoomGross);
  const discounts = grossPerRoom.map((g) => (offer ? Math.round((g * offer.discount_percent) / 100) : 0));
  const total = grossPerRoom.reduce((a, g, i) => a + g - discounts[i], 0);
  const discountTotal = discounts.reduce((a, b) => a + b, 0);
  const rate = Number(c.env.COMMISSION_RATE) || 0.1;
  const commission = Math.round(total * rate);
  const holdMs = (Number(c.env.HOLD_MINUTES) || 10) * 60_000;
  const id = newId();

  // One atomic statement: insert only if every night still has enough free rooms.
  // SQLite serialises writes, so two buyers can never both pass this check for the last room.
  const insertReservation = c.env.DB.prepare(
    `INSERT INTO reservations (id, reference, user_id, property_id, room_type_id, check_in, check_out, nights, rooms, guests,
       total, commission_rate, commission_amount, status, hold_expires_at, guest_name, guest_phone, special_requests, created_at,
       offer_id, discount_amount, unit_ids, unit_labels)
     SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,'awaiting_payment',?14,?15,?16,?17,?18,?19,?20,?21,?22
     WHERE NOT EXISTS (
       WITH RECURSIVE nights(d) AS (
         SELECT ?6 UNION ALL SELECT date(d, '+1 day') FROM nights WHERE date(d, '+1 day') < ?7
       )
       SELECT 1 FROM nights n
       WHERE (
         SELECT COALESCE(SUM(r.rooms), 0) FROM reservations r
         WHERE r.room_type_id = ?5 AND r.check_in <= n.d AND r.check_out > n.d
           AND (r.status IN ('confirmed','checked_in') OR (r.status = 'awaiting_payment' AND r.hold_expires_at > ?18))
       ) + ?9 > (SELECT units FROM room_types WHERE id = ?5)
     )`,
  ).bind(id, newReference(), user.id, rt.property_id, rt.id, ci, co, nights, rooms, guests, total, rate, commission,
    now + holdMs, guestName, guestPhone, requests, now, offer?.id ?? null, discountTotal,
    unitIds.length ? JSON.stringify(unitIds) : null, unitIds.length ? JSON.stringify(unitLabels) : null);

  const takenMsg = 'Sorry, those rooms were just taken. Please choose other dates or a different room.';
  if (unitIds.length) {
    // Insert the reservation and lock each chosen room for every night in one transaction.
    // A clash on (room, night) violates the primary key and rolls everything back.
    try {
      const out = await c.env.DB.batch([
        cleanupStaleLocks(c.env.DB, rt.property_id),
        insertReservation,
        ...lockUnitStatements(c.env.DB, unitIds, id, ci, co),
      ]);
      if (!out[1].meta.changes) return fail(c, 409, takenMsg);
    } catch {
      return fail(c, 409, takenMsg);
    }
  } else {
    const res = await insertReservation.run();
    if (!res.meta.changes) return fail(c, 409, takenMsg);
  }

  const row = await loadReservation(c.env, id, user.id);
  return c.json({ reservation: reservationJson(row) }, 201);
});

app.get('/reservations', requireAuth, async (c) => {
  const { results } = await c.env.DB.prepare(`${RESERVATION_SELECT} WHERE r.user_id = ? ORDER BY r.created_at DESC LIMIT 100`)
    .bind(c.get('user').id).all<any>();
  const now = Date.now();
  return c.json({
    reservations: results.map((r) => {
      if (r.status === 'awaiting_payment' && r.hold_expires_at < now && r.payment_status !== 'pending') r.status = 'expired';
      return reservationJson(r);
    }),
  });
});

app.get('/reservations/:id', requireAuth, async (c) => {
  const row = await loadReservation(c.env, c.req.param('id') as string, c.get('user').id);
  if (!row) return fail(c, 404, 'Booking not found.');
  return c.json({ reservation: reservationJson(row), cancellation_policy: CANCEL_POLICY });
});

app.post('/reservations/:id/pay', requireAuth, async (c) => {
  const user = c.get('user');
  const b = await c.req.json().catch(() => null) as any;
  const phone = normalizeKenyanPhone(b?.phone ?? '');
  if (!phone) return fail(c, 400, 'Enter a valid M-Pesa number, e.g. 0712 345 678.');

  const r = await loadReservation(c.env, c.req.param('id') as string, user.id);
  if (!r) return fail(c, 404, 'Booking not found.');
  if (r.status !== 'awaiting_payment') return fail(c, 409, 'This booking is no longer awaiting payment.');
  if (r.hold_expires_at < Date.now()) return fail(c, 410, 'Your checkout time ran out. Please start the booking again.');

  // Avoid sending duplicate prompts if the user taps twice.
  const recent = await c.env.DB.prepare(
    `SELECT id FROM payments WHERE reservation_id = ? AND status = 'pending' AND created_at > ?`,
  ).bind(r.id, Date.now() - 60_000).first();
  if (recent) return c.json({ status: 'pending', message: 'M-Pesa prompt already sent. Check your phone.' });

  const paymentId = newId();
  const now = Date.now();
  try {
    const stk = await stkPush(c.env, { phone, amount: r.total, reference: r.reference, description: 'KenyaStay' });
    await c.env.DB.prepare(
      `INSERT INTO payments (id, reservation_id, method, phone, amount, status, checkout_request_id, merchant_request_id, created_at, updated_at)
       VALUES (?,?, 'mpesa', ?, ?, 'pending', ?, ?, ?, ?)`,
    ).bind(paymentId, r.id, phone, r.total, stk.checkoutRequestId, stk.merchantRequestId, now, now).run();

    if (c.env.MPESA_ENV === 'mock') {
      // Simulate the customer entering their PIN. Numbers ending 0000 simulate a cancelled prompt.
      const cancelled = phone.endsWith('0000');
      c.executionCtx.waitUntil((async () => {
        await new Promise((res) => setTimeout(res, 4000));
        await applyPaymentResult(c.env, {
          checkoutRequestId: stk.checkoutRequestId,
          merchantRequestId: stk.merchantRequestId,
          resultCode: cancelled ? 1032 : 0,
          resultDesc: cancelled ? 'Request cancelled by user' : 'The service request is processed successfully.',
          receipt: cancelled ? null : `MOCK${Math.random().toString(36).slice(2, 9).toUpperCase()}`,
          amount: r.total,
        });
      })());
    }
    return c.json({ status: 'pending', message: 'Check your phone and enter your M-Pesa PIN.' });
  } catch (e: any) {
    return fail(c, 502, e?.message ? `M-Pesa could not start the payment: ${e.message}` : 'M-Pesa is unavailable. Please try again.');
  }
});

app.post('/reservations/:id/cancel', requireAuth, async (c) => {
  const user = c.get('user');
  const r = await loadReservation(c.env, c.req.param('id') as string, user.id);
  if (!r) return fail(c, 404, 'Booking not found.');
  const now = Date.now();

  if (r.status === 'awaiting_payment') {
    await c.env.DB.batch([
      c.env.DB.prepare(`UPDATE reservations SET status='cancelled', cancelled_at=? WHERE id=? AND status='awaiting_payment'`).bind(now, r.id),
      releaseUnits(c.env.DB, r.id),
    ]);
    return c.json({ status: 'cancelled', refund_eligible: false });
  }
  if (r.status !== 'confirmed') return fail(c, 409, 'This booking can no longer be cancelled.');

  const refundEligible = r.check_in >= addDays(todayNairobi(), 2);
  const next = refundEligible ? 'refund_pending' : 'cancelled';
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE reservations SET status=?, cancelled_at=? WHERE id=? AND status='confirmed'`).bind(next, now, r.id),
    releaseUnits(c.env.DB, r.id),
  ]);
  await c.env.DB.prepare(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail, created_at) VALUES (?,?,?,?,?,?)`)
    .bind(user.id, 'reservation.cancel', 'reservation', r.id, JSON.stringify({ refundEligible }), now).run();
  const owner = await ownerIdOf(c.env.DB, r.property_id);
  if (owner) {
    await notify(c.env.DB, owner, 'booking_cancelled', 'Booking cancelled',
      `${r.guest_name} cancelled ${r.reference} (${r.check_in} to ${r.check_out}).`, { reservation_id: r.id });
  }
  if (refundEligible && c.env.AUTO_REFUNDS === 'on') await startRefund(c.env, r.id, null).catch((e) => console.error('auto refund failed', e));
  return c.json({
    status: next,
    refund_eligible: refundEligible,
    message: refundEligible ? 'Cancelled. Your refund will be processed to your M-Pesa number.' : 'Cancelled. This booking is inside the 48-hour window, so it is not refundable.',
  });
});

app.post('/reservations/:id/review', requireAuth, async (c) => {
  const user = c.get('user');
  const b = await c.req.json().catch(() => null) as any;
  const rating = Number(b?.rating);
  if (!Number.isInteger(rating) || rating < 1 || rating > 5) return fail(c, 400, 'Choose a rating from 1 to 5.');
  const r = await loadReservation(c.env, c.req.param('id') as string, user.id);
  if (!r) return fail(c, 404, 'Booking not found.');
  // A stay counts once the owner has checked the guest out, or the check-out date has passed.
  const stayed = r.status === 'checked_out' || (['confirmed', 'checked_in'].includes(r.status) && r.check_out <= todayNairobi());
  if (!stayed) return fail(c, 403, 'You can review a property after your stay.');
  if (r.reviewed) return fail(c, 409, 'You already reviewed this stay.');

  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO reviews (id, reservation_id, user_id, property_id, rating, comment, created_at) VALUES (?,?,?,?,?,?,?)`)
      .bind(newId(), r.id, user.id, r.property_id, rating, b?.comment ? String(b.comment).slice(0, 1000) : null, Date.now()),
    c.env.DB.prepare(
      `UPDATE properties SET rating_avg = (SELECT AVG(rating) FROM reviews WHERE property_id = ?1),
         rating_count = (SELECT COUNT(*) FROM reviews WHERE property_id = ?1) WHERE id = ?1`,
    ).bind(r.property_id),
  ]);
  const owner = await ownerIdOf(c.env.DB, r.property_id);
  if (owner) {
    await notify(c.env.DB, owner, 'review', 'New guest review',
      `${rating} star${rating === 1 ? '' : 's'} for ${r.property_name}.`, { property_id: r.property_id });
  }
  return c.json({ ok: true }, 201);
});

// ------------------------------------------------------------------ M-Pesa callback
/**
 * Applies a payment result. Idempotent: Safaricom may deliver the same callback more than once,
 * and only the first delivery for a payment that is still 'pending' changes anything.
 */
async function applyPaymentResult(env: Env, cb: ReturnType<typeof parseCallback> & {}) {
  const payment = await env.DB.prepare('SELECT * FROM payments WHERE checkout_request_id = ?').bind(cb.checkoutRequestId).first<any>();
  if (!payment || payment.status !== 'pending') return;
  const now = Date.now();

  if (cb.resultCode !== 0) {
    const status = cb.resultCode === 1032 ? 'cancelled' : 'failed';
    await env.DB.prepare(`UPDATE payments SET status=?, result_desc=?, updated_at=? WHERE id=? AND status='pending'`)
      .bind(status, cb.resultDesc, now, payment.id).run();
    return; // the checkout hold stays until it expires, so the guest can retry
  }

  const r = await env.DB.prepare('SELECT * FROM reservations WHERE id = ?').bind(payment.reservation_id).first<any>();
  if (!r) return;

  let reservationStatus = r.status;
  const underpaid = cb.amount != null && cb.amount < payment.amount;
  if (underpaid) {
    reservationStatus = 'refund_pending';
  } else if (r.status === 'awaiting_payment' || r.status === 'expired') {
    if (r.hold_expires_at > now) {
      reservationStatus = 'confirmed';
    } else {
      // Paid after the hold lapsed: only confirm if the rooms are still free.
      const overlaps = await overlapsFor(env.DB, [r.room_type_id], r.check_in, r.check_out, r.id);
      const rt = await env.DB.prepare('SELECT units FROM room_types WHERE id = ?').bind(r.room_type_id).first<{ units: number }>();
      const free = unitsFree(rt?.units ?? 0, overlaps.get(r.room_type_id) ?? [], r.check_in, r.check_out);
      reservationStatus = free >= r.rooms ? 'confirmed' : 'refund_pending';
      // Specific rooms must also still be free.
      if (reservationStatus === 'confirmed' && r.unit_ids) {
        const taken = await takenUnits(env.DB, r.property_id, r.check_in, r.check_out, r.id);
        if ((JSON.parse(r.unit_ids) as string[]).some((u) => taken.has(u))) reservationStatus = 'refund_pending';
      }
    }
  } else if (r.status === 'cancelled') {
    reservationStatus = 'refund_pending'; // paid for a booking the guest already cancelled
  }

  await env.DB.batch([
    env.DB.prepare(`UPDATE payments SET status='success', mpesa_receipt=?, result_desc=?, updated_at=? WHERE id=? AND status='pending'`)
      .bind(cb.receipt, underpaid ? 'Amount mismatch' : cb.resultDesc, now, payment.id),
    env.DB.prepare(`UPDATE reservations SET status=?, hold_expires_at=NULL WHERE id=?`).bind(reservationStatus, r.id),
    ...(r.unit_ids && reservationStatus === 'confirmed'
      ? lockUnitStatements(env.DB, JSON.parse(r.unit_ids) as string[], r.id, r.check_in, r.check_out, true)
      : r.unit_ids ? [releaseUnits(env.DB, r.id)] : []),
    env.DB.prepare(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail, created_at) VALUES (NULL,'payment.success','payment',?,?,?)`)
      .bind(payment.id, JSON.stringify({ reservationStatus, receipt: cb.receipt }), now),
  ]);

  // Tell the people involved (best-effort; failures never undo the payment).
  if (reservationStatus !== r.status) {
    const prop = await env.DB.prepare('SELECT name, owner_id FROM properties WHERE id = ?').bind(r.property_id).first<{ name: string; owner_id: string | null }>();
    if (reservationStatus === 'confirmed') {
      await notify(env.DB, r.user_id, 'booking_confirmed', 'Booking confirmed',
        `Your stay at ${prop?.name ?? 'the property'} is confirmed. Reference ${r.reference}.`, { reservation_id: r.id });
      if (prop?.owner_id) {
        await notify(env.DB, prop.owner_id, 'new_booking', 'New booking',
          `${r.guest_name} booked ${r.check_in} to ${r.check_out} (${r.reference}).`, { reservation_id: r.id });
      }
    } else if (reservationStatus === 'refund_pending') {
      await notify(env.DB, r.user_id, 'refund_pending', 'Refund on its way',
        `We could not hold your room for ${r.reference}, so your payment will be refunded to your M-Pesa number.`, { reservation_id: r.id });
      if (env.AUTO_REFUNDS === 'on') await startRefund(env, r.id, null).catch((e) => console.error('auto refund failed', e));
    }
  }
}

app.post('/mpesa/callback', async (c) => {
  // Daraja does not sign callbacks, so the URL we registered carries a secret token.
  const expected = c.env.MPESA_CALLBACK_TOKEN ?? '';
  if (c.env.MPESA_ENV !== 'mock' && (!expected || !safeEqual(c.req.query('token') ?? '', expected))) {
    return c.json({ ResultCode: 1, ResultDesc: 'Rejected' }, 403);
  }
  const parsed = parseCallback(await c.req.json().catch(() => null));
  if (parsed) await applyPaymentResult(c.env, parsed);
  // Always acknowledge so Safaricom stops retrying.
  return c.json({ ResultCode: 0, ResultDesc: 'Accepted' });
});

// ------------------------------------------------------------------ media (R2)
app.get('/media/*', async (c) => {
  const key = decodeURIComponent(c.req.path.replace(/^\/+media\//, ''));
  if (key.startsWith('private/')) return fail(c, 404, 'Not found.'); // verification documents are never public
  const obj = await c.env.MEDIA.get(key);
  if (!obj) return fail(c, 404, 'Not found.');
  const headers = new Headers();
  headers.set('Content-Type', obj.httpMetadata?.contentType ?? 'application/octet-stream');
  headers.set('Cache-Control', 'public, max-age=31536000, immutable');
  return new Response(obj.body, { headers });
});

app.put('/properties/:id/images', requireAuth, async (c) => {
  const user = c.get('user');
  const p = await c.env.DB.prepare('SELECT id, owner_id, images, image_url FROM properties WHERE id = ?').bind(c.req.param('id')).first<any>();
  if (!p) return fail(c, 404, 'Property not found.');
  if (user.role !== 'admin' && p.owner_id !== user.id) return fail(c, 403, 'You do not manage this property.');
  const type = c.req.header('Content-Type') ?? '';
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return fail(c, 415, 'Upload a JPEG, PNG or WebP image.');
  const data = await c.req.arrayBuffer();
  if (data.byteLength > 5 * 1024 * 1024) return fail(c, 413, 'Images must be under 5 MB.');
  if (!looksLikeImage(data, type)) return fail(c, 415, 'That file is not a valid image.');

  const key = `properties/${p.id}/${newId()}`;
  await c.env.MEDIA.put(key, data, { httpMetadata: { contentType: type } });
  const url = `${c.env.PUBLIC_API_URL.replace(/\/+$/, '')}/media/${key}`;
  const images = [...parseJson<string[]>(p.images, []), url];
  await c.env.DB.prepare('UPDATE properties SET images = ?, image_url = COALESCE(image_url, ?) WHERE id = ?')
    .bind(JSON.stringify(images), url, p.id).run();
  return c.json({ url }, 201);
});

// ------------------------------------------------------------------ sub-apps
app.route('/', layoutPublic);
app.route('/business', bizGrowth);
app.route('/admin', adminGrowth);
app.route('/admin', adminRoles);
app.route('/admin', adminDocuments);
app.route('/', documents);
app.route('/', roles);
app.route('/', growth);
app.route('/business', business);
app.route('/admin', admin);
app.route('/', social);

app.notFound((c) => fail(c, 404, 'Not found.'));
app.onError((err, c) => {
  console.error(err);
  return fail(c, 500, 'Something went wrong on our side. Please try again.');
});

export default {
  fetch: app.fetch,
  // Runs on the schedule in wrangler.toml: refreshes connected calendars (Booking.com, Airbnb, ...).
  async scheduled(_event: unknown, env: Env, ctx: { waitUntil(p: Promise<unknown>): void }) {
    setChannelEnv(env, ctx);
    ctx.waitUntil(syncDueFeeds(env));
  },
};
