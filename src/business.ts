// Hotel owner dashboard API. Every route is scoped to properties the caller owns.
import { Hono } from 'hono';
import { AppEnv, addDays, isValidDate, newId, parseJson, todayNairobi } from './lib';
import { bizLayout } from './layout';
import {
  Ctx,
  RESERVATION_SELECT,
  audit,
  fail,
  notify,
  notifyAdmins,
  propertyJson,
  requireRole,
  reservationJson,
} from './shared';

export const business = new Hono<AppEnv>();
business.use('*', requireRole('business', 'admin'));
business.route('/', bizLayout);

const CATEGORIES = ['hotel', 'resort', 'lodge', 'guesthouse', 'apartment', 'boutique', 'homestay', 'bnb', 'hostel'];
const AMENITIES = ['wifi', 'pool', 'parking', 'restaurant', 'breakfast', 'conference', 'accessible', 'pets', 'gym', 'beach'];

// ------------------------------------------------------------------ helpers
async function ownedProperty(c: Ctx, id: string) {
  const user = c.get('user');
  const p = await c.env.DB.prepare('SELECT * FROM properties WHERE id = ?').bind(id).first<any>();
  // 404 (not 403) so owners cannot probe for other people's property ids.
  if (!p || (user.role !== 'admin' && p.owner_id !== user.id)) return null;
  return p;
}

function str(v: unknown, min: number, max: number): string | null {
  const s = String(v ?? '').trim();
  return s.length >= min && s.length <= max ? s : null;
}

function validateProperty(b: any): { error: string } | { value: any } {
  const name = str(b?.name, 3, 120);
  if (!name) return { error: 'Property name must be 3 to 120 characters.' };
  if (!CATEGORIES.includes(b?.category)) return { error: 'Choose a property type.' };
  const county = str(b?.county, 2, 60);
  const town = str(b?.town, 2, 60);
  if (!county || !town) return { error: 'Enter the county and town.' };
  const description = str(b?.description, 20, 2000);
  if (!description) return { error: 'Write a description of at least 20 characters.' };
  const address = b?.address ? str(b.address, 2, 200) : null;
  if (b?.address && !address) return { error: 'Address is too long.' };
  const policies = b?.policies ? str(b.policies, 2, 1000) : null;
  if (b?.policies && !policies) return { error: 'Policies must be under 1000 characters.' };
  const lat = b?.lat == null || b.lat === '' ? null : Number(b.lat);
  const lng = b?.lng == null || b.lng === '' ? null : Number(b.lng);
  if ((lat != null && (!Number.isFinite(lat) || lat < -90 || lat > 90)) || (lng != null && (!Number.isFinite(lng) || lng < -180 || lng > 180))) {
    return { error: 'Coordinates are not valid.' };
  }
  const amenities = Array.isArray(b?.amenities) ? b.amenities.filter((a: unknown) => AMENITIES.includes(a as string)) : [];
  return { value: { name, category: b.category, county, town, description, address, policies, lat, lng, amenities: JSON.stringify([...new Set(amenities)]) } };
}

function validateRoom(b: any): { error: string } | { value: any } {
  const name = str(b?.name, 2, 80);
  if (!name) return { error: 'Room name must be 2 to 80 characters.' };
  const description = b?.description ? str(b.description, 1, 300) : null;
  if (b?.description && !description) return { error: 'Room description is too long.' };
  const capacity = Number(b?.capacity), units = Number(b?.units), base = Number(b?.base_price);
  if (!Number.isInteger(capacity) || capacity < 1 || capacity > 20) return { error: 'Guests per room must be between 1 and 20.' };
  if (!Number.isInteger(units) || units < 1 || units > 200) return { error: 'Number of rooms must be between 1 and 200.' };
  if (!Number.isInteger(base) || base < 500 || base > 500000) return { error: 'Nightly price must be between KSh 500 and KSh 500,000.' };
  let weekend: number | null = null;
  if (b?.weekend_price != null && b.weekend_price !== '') {
    weekend = Number(b.weekend_price);
    if (!Number.isInteger(weekend) || weekend < 500 || weekend > 500000) return { error: 'Weekend price must be between KSh 500 and KSh 500,000.' };
  }
  return { value: { name, description, capacity, units, base_price: base, weekend_price: weekend } };
}

const roomJson = (r: any) => ({
  id: r.id,
  name: r.name,
  description: r.description,
  capacity: r.capacity,
  units: r.units,
  base_price: r.base_price,
  weekend_price: r.weekend_price,
  images: parseJson<string[]>(r.images, []),
});

// --------------------------------------------------------------- properties
business.get('/properties', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.*, (SELECT MIN(base_price) FROM room_types WHERE property_id = p.id) AS min_price,
            (SELECT COUNT(*) FROM room_types WHERE property_id = p.id) AS room_count,
            (SELECT COUNT(*) FROM reservations r WHERE r.property_id = p.id AND r.source = 'app' AND r.status IN ('confirmed','checked_in','checked_out')) AS booking_count
     FROM properties p WHERE p.owner_id = ? ORDER BY p.created_at DESC`,
  ).bind(c.get('user').id).all<any>();
  return c.json({ properties: results.map((p) => ({ ...propertyJson(p), room_count: p.room_count, booking_count: p.booking_count })) });
});

business.post('/properties', async (c) => {
  const user = c.get('user');
  const v = validateProperty(await c.req.json().catch(() => null));
  if ('error' in v) return fail(c, 400, v.error);
  const p = v.value;
  const id = newId();
  const status = user.role === 'admin' ? 'active' : 'pending';
  const count = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM properties WHERE owner_id = ?').bind(user.id).first<{ n: number }>();
  if ((count?.n ?? 0) >= 25 && user.role !== 'admin') return fail(c, 429, 'You have reached the limit of 25 properties.');

  await c.env.DB.batch([
    c.env.DB.prepare(
      `INSERT INTO properties (id, owner_id, name, category, county, town, address, lat, lng, description, amenities, policies, images, verified, featured, status, created_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?, '[]', 0, 0, ?, ?)`,
    ).bind(id, user.id, p.name, p.category, p.county, p.town, p.address, p.lat, p.lng, p.description, p.amenities, p.policies, status, Date.now()),
    audit(c.env.DB, user.id, 'property.create', 'property', id, { name: p.name }),
  ]);
  if (status === 'pending') {
    await notifyAdmins(c.env.DB, 'property_submitted', 'Property awaiting approval', `${p.name} (${p.town}) was submitted for review.`, { property_id: id });
  }
  return c.json({ id, status }, 201);
});

business.get('/properties/:id', async (c) => {
  const p = await ownedProperty(c, c.req.param('id') as string);
  if (!p) return fail(c, 404, 'Property not found.');
  const { results: rooms } = await c.env.DB.prepare('SELECT * FROM room_types WHERE property_id = ? ORDER BY base_price').bind(p.id).all<any>();
  return c.json({ property: propertyJson(p), rooms: rooms.map(roomJson) });
});

business.put('/properties/:id', async (c) => {
  const p = await ownedProperty(c, c.req.param('id') as string);
  if (!p) return fail(c, 404, 'Property not found.');
  const v = validateProperty(await c.req.json().catch(() => null));
  if ('error' in v) return fail(c, 400, v.error);
  const x = v.value;
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE properties SET name=?, category=?, county=?, town=?, address=?, lat=?, lng=?, description=?, amenities=?, policies=? WHERE id=?`,
    ).bind(x.name, x.category, x.county, x.town, x.address, x.lat, x.lng, x.description, x.amenities, x.policies, p.id),
    audit(c.env.DB, c.get('user').id, 'property.update', 'property', p.id),
  ]);
  return c.json({ ok: true });
});

business.delete('/properties/:id/images', async (c) => {
  const p = await ownedProperty(c, c.req.param('id') as string);
  if (!p) return fail(c, 404, 'Property not found.');
  const b = (await c.req.json().catch(() => null)) as any;
  const url = String(b?.url ?? '');
  const images = parseJson<string[]>(p.images, []);
  if (!images.includes(url)) return fail(c, 404, 'Photo not found.');
  const rest = images.filter((u) => u !== url);
  const cover = p.image_url === url ? (rest[0] ?? null) : p.image_url;
  await c.env.DB.prepare('UPDATE properties SET images = ?, image_url = ? WHERE id = ?').bind(JSON.stringify(rest), cover, p.id).run();
  const key = url.includes('/media/') ? decodeURIComponent(url.split('/media/')[1]) : null;
  if (key && key.startsWith(`properties/${p.id}/`)) await c.env.MEDIA.delete(key);
  return c.json({ ok: true });
});

/** Choose which uploaded photo is the cover shown on cards. */
business.post('/properties/:id/cover', async (c) => {
  const p = await ownedProperty(c, c.req.param('id') as string);
  if (!p) return fail(c, 404, 'Property not found.');
  const b = (await c.req.json().catch(() => null)) as any;
  const images = parseJson<string[]>(p.images, []);
  if (!images.includes(String(b?.url ?? ''))) return fail(c, 404, 'Photo not found.');
  const ordered = [b.url, ...images.filter((u) => u !== b.url)];
  await c.env.DB.prepare('UPDATE properties SET images = ?, image_url = ? WHERE id = ?').bind(JSON.stringify(ordered), b.url, p.id).run();
  return c.json({ ok: true });
});

// -------------------------------------------------------------------- rooms
business.post('/properties/:id/rooms', async (c) => {
  const p = await ownedProperty(c, c.req.param('id') as string);
  if (!p) return fail(c, 404, 'Property not found.');
  const v = validateRoom(await c.req.json().catch(() => null));
  if ('error' in v) return fail(c, 400, v.error);
  const r = v.value;
  const id = newId();
  await c.env.DB.prepare(
    `INSERT INTO room_types (id, property_id, name, description, capacity, units, base_price, weekend_price, amenities) VALUES (?,?,?,?,?,?,?,?, '[]')`,
  ).bind(id, p.id, r.name, r.description, r.capacity, r.units, r.base_price, r.weekend_price).run();
  return c.json({ id }, 201);
});

async function ownedRoom(c: Ctx, roomId: string) {
  const room = await c.env.DB.prepare('SELECT * FROM room_types WHERE id = ?').bind(roomId).first<any>();
  if (!room) return null;
  const p = await ownedProperty(c, room.property_id);
  return p ? room : null;
}

business.put('/rooms/:id', async (c) => {
  const room = await ownedRoom(c, c.req.param('id') as string);
  if (!room) return fail(c, 404, 'Room not found.');
  const v = validateRoom(await c.req.json().catch(() => null));
  if ('error' in v) return fail(c, 400, v.error);
  const r = v.value;
  // Reducing the number of rooms must not strand existing bookings.
  if (r.units < room.units) {
    const { results } = await c.env.DB.prepare(
      `SELECT check_in, check_out, rooms FROM reservations
       WHERE room_type_id = ? AND check_out > ? AND (status IN ('confirmed','checked_in') OR (status='awaiting_payment' AND hold_expires_at > ?))`,
    ).bind(room.id, todayNairobi(), Date.now()).all<any>();
    let peak = 0;
    for (const x of results) {
      for (let d = x.check_in < todayNairobi() ? todayNairobi() : x.check_in; d < x.check_out; d = addDays(d, 1)) {
        const booked = results.filter((y) => y.check_in <= d && y.check_out > d).reduce((s, y) => s + y.rooms, 0);
        peak = Math.max(peak, booked);
      }
    }
    if (r.units < peak) return fail(c, 409, `You already have up to ${peak} of these rooms booked on some nights, so you cannot go below ${peak}.`);
  }
  // Rooms drawn on the plan decide how many rooms exist; keep that count.
  const drawn = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM units WHERE room_type_id = ? AND kind = 'unit' AND active = 1`).bind(room.id).first<{ n: number }>();
  if ((drawn?.n ?? 0) > 0) r.units = drawn!.n;
  await c.env.DB.prepare(
    `UPDATE room_types SET name=?, description=?, capacity=?, units=?, base_price=?, weekend_price=? WHERE id=?`,
  ).bind(r.name, r.description, r.capacity, r.units, r.base_price, r.weekend_price, room.id).run();
  return c.json({ ok: true });
});

business.delete('/rooms/:id', async (c) => {
  const room = await ownedRoom(c, c.req.param('id') as string);
  if (!room) return fail(c, 404, 'Room not found.');
  const drawn = await c.env.DB.prepare('SELECT 1 FROM units WHERE room_type_id = ? LIMIT 1').bind(room.id).first();
  if (drawn) return fail(c, 409, 'Remove this room type from the plan first.');
  const any = await c.env.DB.prepare('SELECT 1 FROM reservations WHERE room_type_id = ? LIMIT 1').bind(room.id).first();
  if (any) return fail(c, 409, 'This room has booking history and cannot be deleted. Edit it instead.');
  await c.env.DB.prepare('DELETE FROM room_types WHERE id = ?').bind(room.id).run();
  return c.json({ ok: true });
});

// ------------------------------------------------------------- reservations
business.get('/reservations', async (c) => {
  const uid = c.get('user').id;
  const q = c.req.query();
  const today = todayNairobi();
  const where = ['p.owner_id = ?'];
  const args: unknown[] = [uid];
  let order = 'r.created_at DESC';

  if (q.property_id) { where.push('r.property_id = ?'); args.push(q.property_id); }
  switch (q.scope) {
    case 'arrivals':   where.push(`r.status = 'confirmed' AND r.check_in = ?`); args.push(today); order = 'r.created_at ASC'; break;
    case 'departures': where.push(`r.status = 'checked_in' AND r.check_out = ?`); args.push(today); order = 'r.created_at ASC'; break;
    case 'inhouse':    where.push(`r.status = 'checked_in'`); order = 'r.check_out ASC'; break;
    case 'upcoming':   where.push(`r.status = 'confirmed' AND r.check_in >= ?`); args.push(today); order = 'r.check_in ASC'; break;
    case 'history':    where.push(`r.status IN ('checked_out','no_show','cancelled','refund_pending','refunded')`); break;
    default:           where.push(`r.status NOT IN ('awaiting_payment','expired')`); // unpaid holds are noise for owners
  }
  const { results } = await c.env.DB.prepare(`${RESERVATION_SELECT} WHERE ${where.join(' AND ')} ORDER BY ${order} LIMIT 200`)
    .bind(...args).all<any>();
  return c.json({ reservations: results.map(reservationJson) });
});

/** Front-desk actions: check in, check out, mark no-show. */
business.post('/reservations/:id/status', async (c) => {
  const user = c.get('user');
  const b = (await c.req.json().catch(() => null)) as any;
  const action = String(b?.action ?? '');
  const r = await c.env.DB.prepare(
    `SELECT r.*, p.name AS property_name, p.owner_id FROM reservations r JOIN properties p ON p.id = r.property_id WHERE r.id = ?`,
  ).bind(c.req.param('id')).first<any>();
  if (!r || (user.role !== 'admin' && r.owner_id !== user.id)) return fail(c, 404, 'Booking not found.');
  const today = todayNairobi();

  let from: string, to: string;
  if (action === 'check_in') {
    if (r.check_in > today) return fail(c, 409, `Guests can only be checked in from ${r.check_in}.`);
    from = 'confirmed'; to = 'checked_in';
  } else if (action === 'check_out') {
    from = 'checked_in'; to = 'checked_out';
  } else if (action === 'no_show') {
    if (r.check_in >= today) return fail(c, 409, 'A booking can be marked no-show after its check-in date.');
    from = 'confirmed'; to = 'no_show';
  } else {
    return fail(c, 400, 'Unknown action.');
  }
  const res = await c.env.DB.prepare(`UPDATE reservations SET status = ? WHERE id = ? AND status = ?`).bind(to, r.id, from).run();
  if (!res.meta.changes) return fail(c, 409, `This booking is ${r.status.replace('_', ' ')}, so that action is not available.`);
  await audit(c.env.DB, user.id, `reservation.${action}`, 'reservation', r.id).run();

  if (to === 'checked_out') {
    await notify(c.env.DB, r.user_id, 'review_prompt', 'How was your stay?', `Rate your stay at ${r.property_name}.`, { reservation_id: r.id });
  } else if (to === 'checked_in') {
    await notify(c.env.DB, r.user_id, 'checked_in', 'Welcome!', `You are checked in at ${r.property_name}. Enjoy your stay.`, { reservation_id: r.id });
  }
  return c.json({ status: to });
});

// -------------------------------------------------------------------- stats
business.get('/stats', async (c) => {
  const uid = c.get('user').id;
  const today = todayNairobi();
  const db = c.env.DB;

  const { results: statusRows } = await db.prepare('SELECT status, COUNT(*) AS n FROM properties WHERE owner_id = ? GROUP BY status').bind(uid).all<any>();
  const props: Record<string, number> = { active: 0, pending: 0, suspended: 0 };
  for (const r of statusRows) props[r.status] = r.n;

  const ops = await db.prepare(
    `SELECT
       SUM(CASE WHEN r.status = 'confirmed' AND r.check_in = ?1 THEN 1 ELSE 0 END) AS arrivals_today,
       SUM(CASE WHEN r.status = 'checked_in' AND r.check_out = ?1 THEN 1 ELSE 0 END) AS departures_today,
       SUM(CASE WHEN r.status = 'checked_in' THEN 1 ELSE 0 END) AS in_house,
       SUM(CASE WHEN r.status = 'confirmed' AND r.check_in >= ?1 THEN 1 ELSE 0 END) AS upcoming
     FROM reservations r JOIN properties p ON p.id = r.property_id WHERE p.owner_id = ?2`,
  ).bind(today, uid).first<any>();

  const since = Date.now() - 30 * 86400_000;
  const money = await db.prepare(
    `SELECT COUNT(*) AS bookings, COALESCE(SUM(r.total),0) AS gross, COALESCE(SUM(r.commission_amount),0) AS commission
     FROM reservations r JOIN properties p ON p.id = r.property_id
     WHERE p.owner_id = ? AND r.status IN ('confirmed','checked_in','checked_out') AND r.source = 'app' AND r.created_at >= ?`,
  ).bind(uid, since).first<any>();

  // Revenue per day (Nairobi time) for the last 14 days.
  const { results: dayRows } = await db.prepare(
    `SELECT date(r.created_at / 1000 + 10800, 'unixepoch') AS d, COUNT(*) AS bookings, SUM(r.total) AS revenue
     FROM reservations r JOIN properties p ON p.id = r.property_id
     WHERE p.owner_id = ? AND r.status IN ('confirmed','checked_in','checked_out') AND r.source = 'app' AND r.created_at >= ?
     GROUP BY d`,
  ).bind(uid, Date.now() - 15 * 86400_000).all<any>();
  const byDay = new Map(dayRows.map((r) => [r.d, r]));
  const daily = [];
  for (let i = 13; i >= 0; i--) {
    const d = addDays(today, -i);
    daily.push({ date: d, bookings: byDay.get(d)?.bookings ?? 0, revenue: byDay.get(d)?.revenue ?? 0 });
  }

  // Occupancy over the next 7 nights.
  const unitsRow = await db.prepare(
    `SELECT COALESCE(SUM(rt.units),0) AS units FROM room_types rt JOIN properties p ON p.id = rt.property_id WHERE p.owner_id = ? AND p.status = 'active'`,
  ).bind(uid).first<{ units: number }>();
  const end = addDays(today, 7);
  const { results: booked } = await db.prepare(
    `SELECT r.check_in, r.check_out, r.rooms FROM reservations r JOIN properties p ON p.id = r.property_id
     WHERE p.owner_id = ? AND r.status IN ('confirmed','checked_in') AND r.check_in < ? AND r.check_out > ?`,
  ).bind(uid, end, today).all<any>();
  let roomNights = 0;
  for (let i = 0; i < 7; i++) {
    const d = addDays(today, i);
    roomNights += booked.filter((r) => r.check_in <= d && r.check_out > d).reduce((s, r) => s + r.rooms, 0);
  }
  const capacity = (unitsRow?.units ?? 0) * 7;

  const unanswered = await db.prepare(
    `SELECT COUNT(*) AS n FROM reviews v JOIN properties p ON p.id = v.property_id WHERE p.owner_id = ? AND v.reply IS NULL`,
  ).bind(uid).first<{ n: number }>();
  const unreadMsgs = await db.prepare(
    `SELECT COUNT(*) AS n FROM messages m JOIN threads t ON t.id = m.thread_id JOIN properties p ON p.id = t.property_id
     WHERE p.owner_id = ? AND m.sender_role = 'guest' AND m.read_at IS NULL`,
  ).bind(uid).first<{ n: number }>();

  return c.json({
    properties: props,
    today: {
      arrivals: ops?.arrivals_today ?? 0,
      departures: ops?.departures_today ?? 0,
      in_house: ops?.in_house ?? 0,
      upcoming: ops?.upcoming ?? 0,
    },
    last_30_days: {
      bookings: money?.bookings ?? 0,
      gross: money?.gross ?? 0,
      commission: money?.commission ?? 0,
      net: (money?.gross ?? 0) - (money?.commission ?? 0),
    },
    daily,
    occupancy_next_7_days: capacity > 0 ? Math.round((roomNights / capacity) * 100) : 0,
    unanswered_reviews: unanswered?.n ?? 0,
    unread_messages: unreadMsgs?.n ?? 0,
  });
});

// ------------------------------------------------------------------ reviews
business.get('/reviews', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT v.id, v.rating, v.comment, v.created_at, v.reply, v.reply_at, p.name AS property_name, u.full_name
     FROM reviews v JOIN properties p ON p.id = v.property_id JOIN users u ON u.id = v.user_id
     WHERE p.owner_id = ? ORDER BY v.reply IS NOT NULL, v.created_at DESC LIMIT 100`,
  ).bind(c.get('user').id).all<any>();
  return c.json({
    reviews: results.map((r) => ({
      id: r.id,
      rating: r.rating,
      comment: r.comment,
      created_at: r.created_at,
      reply: r.reply,
      property_name: r.property_name,
      author: String(r.full_name).split(' ')[0],
    })),
  });
});

business.post('/reviews/:id/reply', async (c) => {
  const user = c.get('user');
  const b = (await c.req.json().catch(() => null)) as any;
  const reply = str(b?.reply, 2, 600);
  if (!reply) return fail(c, 400, 'Write a reply of 2 to 600 characters.');
  const v = await c.env.DB.prepare(
    `SELECT v.id, v.user_id, v.reply, p.owner_id, p.name AS property_name, p.id AS property_id
     FROM reviews v JOIN properties p ON p.id = v.property_id WHERE v.id = ?`,
  ).bind(c.req.param('id')).first<any>();
  if (!v || (user.role !== 'admin' && v.owner_id !== user.id)) return fail(c, 404, 'Review not found.');
  await c.env.DB.prepare('UPDATE reviews SET reply = ?, reply_at = ? WHERE id = ?').bind(reply, Date.now(), v.id).run();
  await notify(c.env.DB, v.user_id, 'review_reply', 'The property replied to your review', v.property_name, { property_id: v.property_id });
  return c.json({ ok: true });
});

// ------------------------------------------------------------------- offers
business.get('/properties/:id/offers', async (c) => {
  const p = await ownedProperty(c, c.req.param('id') as string);
  if (!p) return fail(c, 404, 'Property not found.');
  const { results } = await c.env.DB.prepare(
    `SELECT id, title, description, discount_percent, valid_from, valid_to, active FROM offers WHERE property_id = ? ORDER BY created_at DESC LIMIT 50`,
  ).bind(p.id).all<any>();
  return c.json({ offers: results.map((o) => ({ ...o, active: !!o.active })) });
});

business.post('/properties/:id/offers', async (c) => {
  const p = await ownedProperty(c, c.req.param('id') as string);
  if (!p) return fail(c, 404, 'Property not found.');
  const b = (await c.req.json().catch(() => null)) as any;
  const title = str(b?.title, 3, 80);
  const description = b?.description ? str(b.description, 1, 300) : null;
  const pct = Number(b?.discount_percent);
  if (!title) return fail(c, 400, 'Offer title must be 3 to 80 characters.');
  if (!Number.isInteger(pct) || pct < 1 || pct > 70) return fail(c, 400, 'Discount must be a whole number from 1 to 70 percent.');
  if (!isValidDate(b?.valid_from) || !isValidDate(b?.valid_to) || b.valid_to < b.valid_from) return fail(c, 400, 'Choose valid start and end dates.');
  if (b.valid_to < todayNairobi()) return fail(c, 400, 'The offer period has already ended.');
  const active = await c.env.DB.prepare('SELECT COUNT(*) AS n FROM offers WHERE property_id = ? AND active = 1 AND valid_to >= ?').bind(p.id, todayNairobi()).first<{ n: number }>();
  if ((active?.n ?? 0) >= 10) return fail(c, 429, 'You can have up to 10 active offers per property.');
  const id = newId();
  await c.env.DB.prepare(
    `INSERT INTO offers (id, property_id, title, description, discount_percent, valid_from, valid_to, active, created_at) VALUES (?,?,?,?,?,?,?,1,?)`,
  ).bind(id, p.id, title, description, pct, b.valid_from, b.valid_to, Date.now()).run();
  return c.json({ id }, 201);
});

business.delete('/offers/:id', async (c) => {
  const o = await c.env.DB.prepare('SELECT id, property_id FROM offers WHERE id = ?').bind(c.req.param('id')).first<any>();
  if (!o || !(await ownedProperty(c, o.property_id))) return fail(c, 404, 'Offer not found.');
  await c.env.DB.prepare('UPDATE offers SET active = 0 WHERE id = ?').bind(o.id).run();
  return c.json({ ok: true });
});
