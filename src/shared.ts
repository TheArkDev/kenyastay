// Helpers shared by the main app and the owner / admin / social sub-apps.
import type { Context } from 'hono';
import { AppEnv, Env, newId, parseJson, verifyJwt } from './lib';
import { deliver } from './channels';

export type Ctx = Context<AppEnv>;

export const fail = (c: Ctx, status: number, message: string) => c.json({ error: message }, status as any);

export async function requireAuth(c: Ctx, next: () => Promise<void>) {
  const header = c.req.header('Authorization') ?? '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const payload = token ? await verifyJwt(token, c.env.JWT_SECRET) : null;
  if (!payload) return fail(c, 401, 'Please sign in to continue.');
  c.set('user', { id: payload.sub, role: payload.role });
  await next();
}

/**
 * Requires a signed-in user whose CURRENT role (read from the database, not the token)
 * is one of `roles`. Reading the database means a demoted or suspended owner loses access immediately.
 */
export function requireRole(...roles: string[]) {
  return async (c: Ctx, next: () => Promise<void>) => {
    const header = c.req.header('Authorization') ?? '';
    const token = header.startsWith('Bearer ') ? header.slice(7) : '';
    const payload = token ? await verifyJwt(token, c.env.JWT_SECRET) : null;
    if (!payload) return fail(c, 401, 'Please sign in to continue.');
    const row = await c.env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(payload.sub).first<{ role: string }>();
    if (!row || !roles.includes(row.role)) return fail(c, 403, 'You do not have access to this area.');
    c.set('user', { id: payload.sub as string, role: row.role });
    await next();
  };
}

export async function optionalUserId(c: Ctx): Promise<string | null> {
  const header = c.req.header('Authorization') ?? '';
  if (!header.startsWith('Bearer ')) return null;
  const payload = await verifyJwt(header.slice(7), c.env.JWT_SECRET);
  return payload ? (payload.sub as string) : null;
}

export function propertyJson(p: any) {
  return {
    id: p.id,
    name: p.name,
    category: p.category,
    county: p.county,
    town: p.town,
    address: p.address,
    lat: p.lat,
    lng: p.lng,
    description: p.description,
    amenities: parseJson<string[]>(p.amenities, []),
    policies: p.policies,
    image_url: p.image_url,
    images: parseJson<string[]>(p.images, []),
    verified: !!p.verified,
    featured: !!p.featured,
    status: p.status,
    rating_avg: Math.round((p.rating_avg ?? 0) * 10) / 10,
    rating_count: p.rating_count ?? 0,
    min_price: p.min_price ?? null,
    offer_percent: p.offer_percent ?? null,
  };
}

export function reservationJson(r: any) {
  return {
    id: r.id,
    reference: r.reference,
    status: r.status,
    check_in: r.check_in,
    check_out: r.check_out,
    nights: r.nights,
    rooms: r.rooms,
    guests: r.guests,
    total: r.total,
    discount_amount: r.discount_amount ?? 0,
    unit_labels: r.unit_labels ? JSON.parse(r.unit_labels) : [],
    guest_name: r.guest_name,
    guest_phone: r.guest_phone,
    special_requests: r.special_requests,
    hold_expires_at: r.status === 'awaiting_payment' ? r.hold_expires_at : null,
    property: { id: r.property_id, name: r.property_name, town: r.property_town, county: r.property_county, image_url: r.property_image },
    room_type: { id: r.room_type_id, name: r.room_type_name },
    payment_status: r.payment_status ?? null,
    mpesa_receipt: r.mpesa_receipt ?? null,
    reviewed: !!r.reviewed,
    created_at: r.created_at,
  };
}

export const RESERVATION_SELECT = `
  SELECT r.*, p.name AS property_name, p.town AS property_town, p.county AS property_county, p.image_url AS property_image,
         rt.name AS room_type_name,
         (SELECT status FROM payments WHERE reservation_id = r.id ORDER BY created_at DESC LIMIT 1) AS payment_status,
         (SELECT mpesa_receipt FROM payments WHERE reservation_id = r.id AND status = 'success' LIMIT 1) AS mpesa_receipt,
         EXISTS(SELECT 1 FROM reviews v WHERE v.reservation_id = r.id) AS reviewed
  FROM reservations r
  JOIN properties p ON p.id = r.property_id
  JOIN room_types rt ON rt.id = r.room_type_id`;

/** Subquery giving the largest active offer percentage on a property (for badges and sorting). */
export const OFFER_PERCENT_SQL = `(SELECT MAX(o.discount_percent) FROM offers o WHERE o.property_id = p.id AND o.active = 1 AND o.valid_to >= date('now','+3 hours'))`;

// ------------------------------------------------------------- notifications
// The request's environment, so notify() can also send push, SMS and email without every caller passing it.
let channelEnv: Env | null = null;
let channelCtx: { waitUntil(p: Promise<unknown>): void } | null = null;
export function setChannelEnv(env: Env, ctx: { waitUntil(p: Promise<unknown>): void } | null) {
  channelEnv = env;
  channelCtx = ctx;
}

export async function notify(
  db: D1Database,
  userId: string,
  type: string,
  title: string,
  body: string,
  data: Record<string, unknown> = {},
) {
  try {
    await db
      .prepare(`INSERT INTO notifications (id, user_id, type, title, body, data, created_at) VALUES (?,?,?,?,?,?,?)`)
      .bind(newId(), userId, type, title, body, JSON.stringify(data), Date.now())
      .run();
    if (channelEnv) {
      const job = deliver(channelEnv, userId, type, title, body, data);
      try { channelCtx ? channelCtx.waitUntil(job) : void job; } catch { void job; }
    }
  } catch (e) {
    console.error('notify failed', e); // never let a notification break the main action
  }
}

export async function notifyAdmins(db: D1Database, type: string, title: string, body: string, data: Record<string, unknown> = {}) {
  const { results } = await db.prepare(`SELECT id FROM users WHERE role = 'admin'`).all<{ id: string }>();
  for (const a of results) await notify(db, a.id, type, title, body, data);
}

export async function ownerIdOf(db: D1Database, propertyId: string): Promise<string | null> {
  const row = await db.prepare('SELECT owner_id FROM properties WHERE id = ?').bind(propertyId).first<{ owner_id: string | null }>();
  return row?.owner_id ?? null;
}

export function audit(db: D1Database, actorId: string | null, action: string, entity: string, entityId: string, detail: unknown = {}) {
  return db
    .prepare(`INSERT INTO audit_logs (actor_id, action, entity, entity_id, detail, created_at) VALUES (?,?,?,?,?,?)`)
    .bind(actorId, action, entity, entityId, JSON.stringify(detail), Date.now());
}
