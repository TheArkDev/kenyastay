// Notifications, guest <-> hotel messaging, public offers, search suggestions, account upgrade.
import { Hono } from 'hono';
import { AppEnv, newId, signJwt } from './lib';
import { Ctx, fail, notify, ownerIdOf, requireAuth } from './shared';

export const social = new Hono<AppEnv>();

// ------------------------------------------------------------ notifications
social.get('/notifications', requireAuth, async (c) => {
  const uid = c.get('user').id;
  const { results } = await c.env.DB.prepare(
    `SELECT id, type, title, body, data, read_at, created_at FROM notifications
     WHERE user_id = ? ORDER BY created_at DESC LIMIT 60`,
  ).bind(uid).all<any>();
  const unread = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL`)
    .bind(uid).first<{ n: number }>();
  return c.json({
    unread: unread?.n ?? 0,
    notifications: results.map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      body: n.body,
      data: n.data ? JSON.parse(n.data) : {},
      read: n.read_at != null,
      created_at: n.created_at,
    })),
  });
});

social.get('/notifications/unread-count', requireAuth, async (c) => {
  const unread = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM notifications WHERE user_id = ? AND read_at IS NULL`)
    .bind(c.get('user').id).first<{ n: number }>();
  const msgs = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM messages m JOIN threads t ON t.id = m.thread_id
     JOIN properties p ON p.id = t.property_id
     WHERE m.read_at IS NULL AND (
       (t.user_id = ?1 AND m.sender_role = 'hotel') OR (p.owner_id = ?1 AND m.sender_role = 'guest'))`,
  ).bind(c.get('user').id).first<{ n: number }>();
  return c.json({ unread: unread?.n ?? 0, unread_messages: msgs?.n ?? 0 });
});

social.post('/notifications/read', requireAuth, async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const uid = c.get('user').id;
  const ids: string[] = Array.isArray(b?.ids) ? b.ids.filter((x: unknown) => typeof x === 'string').slice(0, 100) : [];
  if (ids.length) {
    const ph = ids.map(() => '?').join(',');
    await c.env.DB.prepare(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL AND id IN (${ph})`)
      .bind(Date.now(), uid, ...ids).run();
  } else {
    await c.env.DB.prepare(`UPDATE notifications SET read_at = ? WHERE user_id = ? AND read_at IS NULL`).bind(Date.now(), uid).run();
  }
  return c.json({ ok: true });
});

// ----------------------------------------------------------------- messaging
type ThreadAccess = { thread: any; role: 'guest' | 'hotel'; ownerId: string | null };

async function loadThread(c: Ctx, id: string): Promise<ThreadAccess | null> {
  const t = await c.env.DB.prepare(
    `SELECT t.*, p.owner_id, p.name AS property_name FROM threads t JOIN properties p ON p.id = t.property_id WHERE t.id = ?`,
  ).bind(id).first<any>();
  if (!t) return null;
  const uid = c.get('user').id;
  if (t.user_id === uid) return { thread: t, role: 'guest', ownerId: t.owner_id };
  if (t.owner_id === uid) return { thread: t, role: 'hotel', ownerId: t.owner_id };
  return null; // not a participant
}

social.get('/threads', requireAuth, async (c) => {
  const uid = c.get('user').id;
  const asBusiness = c.req.query('as') === 'business';
  const sql = asBusiness
    ? `SELECT t.id, t.property_id, t.last_message_at, p.name AS property_name, p.image_url, u.full_name AS guest_name,
         (SELECT body FROM messages WHERE thread_id = t.id ORDER BY created_at DESC LIMIT 1) AS last_body,
         (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id AND m.sender_role = 'guest' AND m.read_at IS NULL) AS unread
       FROM threads t JOIN properties p ON p.id = t.property_id JOIN users u ON u.id = t.user_id
       WHERE p.owner_id = ? ORDER BY t.last_message_at DESC LIMIT 100`
    : `SELECT t.id, t.property_id, t.last_message_at, p.name AS property_name, p.image_url, u.full_name AS guest_name,
         (SELECT body FROM messages WHERE thread_id = t.id ORDER BY created_at DESC LIMIT 1) AS last_body,
         (SELECT COUNT(*) FROM messages m WHERE m.thread_id = t.id AND m.sender_role = 'hotel' AND m.read_at IS NULL) AS unread
       FROM threads t JOIN properties p ON p.id = t.property_id JOIN users u ON u.id = t.user_id
       WHERE t.user_id = ? ORDER BY t.last_message_at DESC LIMIT 100`;
  const { results } = await c.env.DB.prepare(sql).bind(uid).all<any>();
  return c.json({
    threads: results.map((t) => ({
      id: t.id,
      property_id: t.property_id,
      property_name: t.property_name,
      property_image: t.image_url,
      guest_name: t.guest_name,
      last_body: t.last_body,
      last_message_at: t.last_message_at,
      unread: t.unread,
    })),
  });
});

/** Start (or continue) a conversation with a property. */
social.post('/threads', requireAuth, async (c) => {
  const uid = c.get('user').id;
  const b = (await c.req.json().catch(() => null)) as any;
  const body = String(b?.body ?? '').trim();
  if (!body) return fail(c, 400, 'Write a message first.');
  if (body.length > 1000) return fail(c, 400, 'Messages are limited to 1000 characters.');
  const prop = await c.env.DB.prepare(`SELECT id, name, owner_id FROM properties WHERE id = ? AND status = 'active'`)
    .bind(b?.property_id).first<any>();
  if (!prop) return fail(c, 404, 'Property not found.');
  if (!prop.owner_id) return fail(c, 409, 'This property cannot receive messages yet.');
  if (prop.owner_id === uid) return fail(c, 400, 'You cannot message your own property.');

  const now = Date.now();
  let thread = await c.env.DB.prepare('SELECT id FROM threads WHERE property_id = ? AND user_id = ?').bind(prop.id, uid).first<{ id: string }>();
  if (!thread) {
    const id = newId();
    await c.env.DB.prepare(`INSERT OR IGNORE INTO threads (id, property_id, user_id, created_at, last_message_at) VALUES (?,?,?,?,?)`)
      .bind(id, prop.id, uid, now, now).run();
    thread = await c.env.DB.prepare('SELECT id FROM threads WHERE property_id = ? AND user_id = ?').bind(prop.id, uid).first<{ id: string }>();
  }
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO messages (id, thread_id, sender_id, sender_role, body, created_at) VALUES (?,?,?,?,?,?)`)
      .bind(newId(), thread!.id, uid, 'guest', body, now),
    c.env.DB.prepare('UPDATE threads SET last_message_at = ? WHERE id = ?').bind(now, thread!.id),
  ]);
  await notify(c.env.DB, prop.owner_id, 'message', 'New message', `A guest wrote to ${prop.name}.`, { thread_id: thread!.id });
  return c.json({ thread_id: thread!.id }, 201);
});

social.get('/threads/:id/messages', requireAuth, async (c) => {
  const access = await loadThread(c, c.req.param('id') as string);
  if (!access) return fail(c, 404, 'Conversation not found.');
  const { thread, role } = access;
  const other = role === 'guest' ? 'hotel' : 'guest';
  const { results } = await c.env.DB.prepare(
    `SELECT id, sender_role, body, created_at FROM messages WHERE thread_id = ? ORDER BY created_at ASC LIMIT 300`,
  ).bind(thread.id).all<any>();
  // Opening the thread marks the other side's messages as read.
  await c.env.DB.prepare(`UPDATE messages SET read_at = ? WHERE thread_id = ? AND sender_role = ? AND read_at IS NULL`)
    .bind(Date.now(), thread.id, other).run();
  const guest = await c.env.DB.prepare('SELECT full_name FROM users WHERE id = ?').bind(thread.user_id).first<{ full_name: string }>();
  return c.json({
    thread: { id: thread.id, property_id: thread.property_id, property_name: thread.property_name, guest_name: guest?.full_name ?? 'Guest' },
    viewer_role: role,
    messages: results.map((m) => ({ id: m.id, from: m.sender_role, body: m.body, created_at: m.created_at })),
  });
});

social.post('/threads/:id/messages', requireAuth, async (c) => {
  const access = await loadThread(c, c.req.param('id') as string);
  if (!access) return fail(c, 404, 'Conversation not found.');
  const b = (await c.req.json().catch(() => null)) as any;
  const body = String(b?.body ?? '').trim();
  if (!body) return fail(c, 400, 'Write a message first.');
  if (body.length > 1000) return fail(c, 400, 'Messages are limited to 1000 characters.');
  const { thread, role } = access;
  const now = Date.now();
  await c.env.DB.batch([
    c.env.DB.prepare(`INSERT INTO messages (id, thread_id, sender_id, sender_role, body, created_at) VALUES (?,?,?,?,?,?)`)
      .bind(newId(), thread.id, c.get('user').id, role, body, now),
    c.env.DB.prepare('UPDATE threads SET last_message_at = ? WHERE id = ?').bind(now, thread.id),
  ]);
  const recipient = role === 'guest' ? access.ownerId : thread.user_id;
  if (recipient) {
    await notify(c.env.DB, recipient, 'message', 'New message',
      role === 'guest' ? `A guest wrote to ${thread.property_name}.` : `${thread.property_name} replied to you.`, { thread_id: thread.id });
  }
  return c.json({ ok: true }, 201);
});

// ------------------------------------------------------------- public extras
/** Active special offers across the platform, biggest discount first. */
social.get('/offers', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT o.id, o.title, o.description, o.discount_percent, o.valid_from, o.valid_to,
            p.id AS property_id, p.name AS property_name, p.town, p.county, p.category, p.image_url,
            p.rating_avg, p.rating_count, p.verified,
            (SELECT MIN(base_price) FROM room_types WHERE property_id = p.id) AS min_price
     FROM offers o JOIN properties p ON p.id = o.property_id
     WHERE o.active = 1 AND o.valid_to >= date('now','+3 hours') AND p.status = 'active'
     ORDER BY o.discount_percent DESC, o.valid_to ASC LIMIT 12`,
  ).all<any>();
  return c.json({ offers: results });
});

/** Search-as-you-type suggestions: places and property names. */
social.get('/suggest', async (c) => {
  const q = (c.req.query('q') ?? '').trim().slice(0, 40);
  if (q.length < 2) return c.json({ suggestions: [] });
  const starts = `${q}%`;
  const has = `%${q}%`;
  const [counties, towns, props] = await Promise.all([
    c.env.DB.prepare(`SELECT DISTINCT county AS label FROM properties WHERE status='active' AND county LIKE ? LIMIT 3`).bind(starts).all<any>(),
    c.env.DB.prepare(`SELECT DISTINCT town AS label, county AS sub FROM properties WHERE status='active' AND town LIKE ? LIMIT 3`).bind(starts).all<any>(),
    c.env.DB.prepare(`SELECT id, name AS label, town || ', ' || county AS sub FROM properties WHERE status='active' AND name LIKE ? LIMIT 5`).bind(has).all<any>(),
  ]);
  return c.json({
    suggestions: [
      ...counties.results.map((r) => ({ type: 'county', label: r.label, sub: 'County' })),
      ...towns.results.map((r) => ({ type: 'town', label: r.label, sub: r.sub })),
      ...props.results.map((r) => ({ type: 'property', label: r.label, sub: r.sub, id: r.id })),
    ],
  });
});

// ----------------------------------------------------------- account upgrade
/** A traveller opts in to list properties. Returns a fresh token carrying the new role. */
social.post('/account/become-business', requireAuth, async (c) => {
  const uid = c.get('user').id;
  const user = await c.env.DB.prepare('SELECT id, email, full_name, phone, role FROM users WHERE id = ?').bind(uid).first<any>();
  if (!user) return fail(c, 404, 'Account not found.');
  if (user.role === 'traveller') {
    await c.env.DB.prepare(`UPDATE users SET role = 'business' WHERE id = ? AND role = 'traveller'`).bind(uid).run();
    user.role = 'business';
  }
  const token = await signJwt({ sub: uid, role: user.role }, c.env.JWT_SECRET);
  return c.json({ token, user });
});

export { ownerIdOf };
