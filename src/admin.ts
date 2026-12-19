// Platform admin API. Admin accounts are created manually (see README), never through the public API.
import { Hono } from 'hono';
import { AppEnv, addDays, todayNairobi } from './lib';
import { RESERVATION_SELECT, audit, fail, notify, propertyJson, requireRole, reservationJson } from './shared';

export const admin = new Hono<AppEnv>();
admin.use('*', requireRole('admin'));

admin.get('/stats', async (c) => {
  const db = c.env.DB;
  const today = todayNairobi();
  const since = Date.now() - 30 * 86400_000;

  const users = await db.prepare(
    `SELECT COUNT(*) AS total, SUM(role='business') AS owners, SUM(role='traveller') AS travellers FROM users`,
  ).first<any>();
  const props = await db.prepare(
    `SELECT COUNT(*) AS total, SUM(status='pending') AS pending, SUM(status='active') AS active, SUM(status='suspended') AS suspended, SUM(verified=1) AS verified FROM properties`,
  ).first<any>();
  const money = await db.prepare(
    `SELECT COUNT(*) AS bookings, COALESCE(SUM(total),0) AS gmv, COALESCE(SUM(commission_amount),0) AS commission
     FROM reservations WHERE status IN ('confirmed','checked_in','checked_out') AND source = 'app' AND created_at >= ?`,
  ).bind(since).first<any>();
  const refunds = await db.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(total),0) AS amount FROM reservations WHERE status = 'refund_pending'`,
  ).first<any>();

  const { results: dayRows } = await db.prepare(
    `SELECT date(created_at / 1000 + 10800, 'unixepoch') AS d, COUNT(*) AS bookings, SUM(total) AS gmv, SUM(commission_amount) AS commission
     FROM reservations WHERE status IN ('confirmed','checked_in','checked_out') AND source = 'app' AND created_at >= ? GROUP BY d`,
  ).bind(Date.now() - 15 * 86400_000).all<any>();
  const byDay = new Map(dayRows.map((r) => [r.d, r]));
  const daily = [];
  for (let i = 13; i >= 0; i--) {
    const d = addDays(today, -i);
    const r = byDay.get(d);
    daily.push({ date: d, bookings: r?.bookings ?? 0, revenue: r?.gmv ?? 0, commission: r?.commission ?? 0 });
  }

  const { results: top } = await db.prepare(
    `SELECT p.id, p.name, p.town, COUNT(*) AS bookings, SUM(r.total) AS gmv
     FROM reservations r JOIN properties p ON p.id = r.property_id
     WHERE r.status IN ('confirmed','checked_in','checked_out') AND r.source = 'app' AND r.created_at >= ?
     GROUP BY p.id ORDER BY gmv DESC LIMIT 5`,
  ).bind(since).all<any>();

  return c.json({
    users: { total: users?.total ?? 0, owners: users?.owners ?? 0, travellers: users?.travellers ?? 0 },
    properties: {
      total: props?.total ?? 0, pending: props?.pending ?? 0, active: props?.active ?? 0,
      suspended: props?.suspended ?? 0, verified: props?.verified ?? 0,
    },
    last_30_days: { bookings: money?.bookings ?? 0, gmv: money?.gmv ?? 0, commission: money?.commission ?? 0 },
    refunds_pending: { count: refunds?.n ?? 0, amount: refunds?.amount ?? 0 },
    pending_applications: (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM applications WHERE status = 'pending'`).first<{ n: number }>())?.n ?? 0,
    pending_companies: (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM companies WHERE status = 'pending'`).first<{ n: number }>())?.n ?? 0,
    daily,
    top_properties: top,
  });
});

// --------------------------------------------------------------- properties
admin.get('/properties', async (c) => {
  const status = c.req.query('status');
  const where = ['pending', 'active', 'suspended'].includes(status ?? '') ? 'WHERE p.status = ?' : '';
  const stmt = c.env.DB.prepare(
    `SELECT p.*, u.full_name AS owner_name, u.email AS owner_email,
            (SELECT MIN(base_price) FROM room_types WHERE property_id = p.id) AS min_price
     FROM properties p LEFT JOIN users u ON u.id = p.owner_id ${where}
     ORDER BY CASE p.status WHEN 'pending' THEN 0 ELSE 1 END, p.created_at DESC LIMIT 200`,
  );
  const { results } = await (where ? stmt.bind(status) : stmt).all<any>();
  return c.json({
    properties: results.map((p) => ({ ...propertyJson(p), owner_name: p.owner_name, owner_email: p.owner_email })),
  });
});

admin.post('/properties/:id/status', async (c) => {
  const actor = c.get('user').id;
  const b = (await c.req.json().catch(() => null)) as any;
  const p = await c.env.DB.prepare('SELECT * FROM properties WHERE id = ?').bind(c.req.param('id')).first<any>();
  if (!p) return fail(c, 404, 'Property not found.');

  const status = b?.status ?? p.status;
  if (!['pending', 'active', 'suspended'].includes(status)) return fail(c, 400, 'Unknown status.');
  const verified = b?.verified === undefined ? p.verified : b.verified ? 1 : 0;
  const featured = b?.featured === undefined ? p.featured : b.featured ? 1 : 0;
  const reason = b?.reason ? String(b.reason).trim().slice(0, 300) : null;

  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE properties SET status = ?, verified = ?, featured = ? WHERE id = ?').bind(status, verified, featured, p.id),
    audit(c.env.DB, actor, 'property.moderate', 'property', p.id, { from: p.status, to: status, verified, featured, reason }),
  ]);

  if (p.owner_id && status !== p.status) {
    if (status === 'active') {
      await notify(c.env.DB, p.owner_id, 'property_approved', 'Your property is live', `${p.name} is now visible to travellers.`, { property_id: p.id });
    } else if (status === 'suspended') {
      await notify(c.env.DB, p.owner_id, 'property_suspended', 'Property suspended', `${p.name} was suspended${reason ? `: ${reason}` : '.'}`, { property_id: p.id });
    }
  }
  return c.json({ ok: true, status, verified: !!verified, featured: !!featured });
});

// ----------------------------------------------------- bookings and payments
admin.get('/reservations', async (c) => {
  const status = c.req.query('status');
  const where = status ? 'WHERE r.status = ?' : '';
  const stmt = c.env.DB.prepare(`${RESERVATION_SELECT} ${where} ORDER BY r.created_at DESC LIMIT 200`);
  const { results } = await (where ? stmt.bind(status) : stmt).all<any>();
  return c.json({ reservations: results.map(reservationJson) });
});

admin.get('/payments', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT py.id, py.amount, py.status, py.phone, py.mpesa_receipt, py.result_desc, py.created_at,
            r.reference, r.guest_name, p.name AS property_name
     FROM payments py JOIN reservations r ON r.id = py.reservation_id JOIN properties p ON p.id = r.property_id
     ORDER BY py.created_at DESC LIMIT 200`,
  ).all<any>();
  return c.json({ payments: results });
});

// ------------------------------------------------------------------ refunds
admin.get('/refunds', async (c) => {
  const { results } = await c.env.DB.prepare(
    `${RESERVATION_SELECT} WHERE r.status IN ('refund_pending','refunded') ORDER BY r.status = 'refund_pending' DESC, r.created_at DESC LIMIT 200`,
  ).all<any>();
  return c.json({
    refunds: results.map((r) => ({ ...reservationJson(r), refund_note: r.refund_note ?? null, refunded_at: r.refunded_at ?? null })),
  });
});

/** Record that the money has been sent back to the guest (done manually in the M-Pesa portal). */
admin.post('/reservations/:id/refund', async (c) => {
  const actor = c.get('user').id;
  const b = (await c.req.json().catch(() => null)) as any;
  const note = String(b?.note ?? '').trim().slice(0, 300);
  if (note.length < 3) return fail(c, 400, 'Add a note such as the M-Pesa reversal reference.');
  const r = await c.env.DB.prepare('SELECT id, user_id, reference, status, total FROM reservations WHERE id = ?').bind(c.req.param('id')).first<any>();
  if (!r) return fail(c, 404, 'Booking not found.');

  const res = await c.env.DB.prepare(
    `UPDATE reservations SET status = 'refunded', refund_note = ?, refunded_at = ? WHERE id = ? AND status = 'refund_pending'`,
  ).bind(note, Date.now(), r.id).run();
  if (!res.meta.changes) return fail(c, 409, 'This booking is not waiting for a refund.');

  await audit(c.env.DB, actor, 'reservation.refund', 'reservation', r.id, { note, amount: r.total }).run();
  await notify(c.env.DB, r.user_id, 'refunded', 'Refund sent', `KSh ${Number(r.total).toLocaleString('en-KE')} for ${r.reference} was returned to your M-Pesa.`, { reservation_id: r.id });
  return c.json({ status: 'refunded' });
});

// -------------------------------------------------------------------- users
admin.get('/users', async (c) => {
  const role = c.req.query('role');
  const where = ['traveller', 'business', 'admin'].includes(role ?? '') ? 'WHERE role = ?' : '';
  const stmt = c.env.DB.prepare(
    `SELECT id, email, phone, full_name, role, created_at,
            (SELECT COUNT(*) FROM reservations r WHERE r.user_id = users.id AND r.status IN ('confirmed','checked_in','checked_out')) AS bookings,
            (SELECT COUNT(*) FROM properties p WHERE p.owner_id = users.id) AS properties
     FROM users ${where} ORDER BY created_at DESC LIMIT 200`,
  );
  const { results } = await (where ? stmt.bind(role) : stmt).all<any>();
  return c.json({ users: results });
});
