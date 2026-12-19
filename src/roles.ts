// Role applications (property owners), role-aware account info, and destination photos.
import { Hono } from 'hono';
import { AppEnv, hashPassword, newId, normalizeKenyanPhone, safeEqual, signJwt } from './lib';
import { KIND_LABEL, docsFor } from './documents';
import { emailEnabled, sendEmail, sendSms, smsEnabled } from './channels';
import { Ctx, audit, fail, notify, notifyAdmins, requireAuth, requireRole } from './shared';
import { looksLikeImage } from './layout';

export const roles = new Hono<AppEnv>();
export const adminRoles = new Hono<AppEnv>();
adminRoles.use('*', requireRole('admin'));

const CATEGORIES = ['hotel', 'resort', 'lodge', 'guesthouse', 'apartment', 'boutique', 'homestay', 'bnb', 'hostel'];

/** Which dashboard a person belongs in, plus the state of any application they made. */
export async function accountInfo(db: D1Database, user: { id: string; role: string }) {
  let accountType = user.role === 'admin' ? 'admin' : user.role === 'business' ? 'business' : 'traveller';
  if (accountType === 'traveller') {
    const co = await db.prepare(`SELECT 1 FROM companies WHERE user_id = ? AND status = 'approved' LIMIT 1`).bind(user.id).first();
    if (co) accountType = 'corporate';
  }
  const app = await db.prepare('SELECT status, reason, business_name FROM applications WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').bind(user.id).first<any>();
  const pendingCo = await db.prepare(`SELECT 1 FROM companies WHERE user_id = ? AND status = 'pending' LIMIT 1`).bind(user.id).first();
  return {
    account_type: accountType,
    application: app ? { status: app.status, reason: app.reason ?? null, business_name: app.business_name } : null,
    company_pending: !!pendingCo,
  };
}

// --------------------------------------------------------------- owner applications
roles.post('/account/apply-business', requireAuth, async (c) => {
  const user = c.get('user');
  const cur = await c.env.DB.prepare('SELECT role FROM users WHERE id = ?').bind(user.id).first<any>();
  if (cur?.role === 'business') return fail(c, 409, 'Your account already has access to the hotel dashboard.');
  if (cur?.role === 'admin') return fail(c, 409, 'Admin accounts cannot apply as a property owner.');
  const b = (await c.req.json().catch(() => null)) as any;
  const name = String(b?.business_name ?? '').trim();
  const town = String(b?.town ?? '').trim();
  const county = String(b?.county ?? '').trim();
  const phone = normalizeKenyanPhone(String(b?.phone ?? ''));
  const category = String(b?.category ?? '');
  const permit = b?.permit_no ? String(b.permit_no).trim().slice(0, 40) : null;
  const description = b?.description ? String(b.description).trim().slice(0, 600) : null;
  if (name.length < 2 || name.length > 100) return fail(c, 400, 'Enter the name of your hotel or property.');
  if (!CATEGORIES.includes(category)) return fail(c, 400, 'Choose what kind of property you run.');
  if (county.length < 2 || town.length < 2) return fail(c, 400, 'Enter the county and town.');
  if (!phone) return fail(c, 400, 'Enter a valid Kenyan phone number we can call.');
  const open = await c.env.DB.prepare(`SELECT 1 FROM applications WHERE user_id = ? AND status = 'pending'`).bind(user.id).first();
  if (open) return fail(c, 409, 'Your application is already waiting for review.');
  const id = newId();
  await c.env.DB.prepare(
    `INSERT INTO applications (id, user_id, business_name, category, county, town, phone, permit_no, description, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,'pending',?)`,
  ).bind(id, user.id, name, category, county, town, phone, permit, description, Date.now()).run();
  await notifyAdmins(c.env.DB, 'application_new', 'New hotel application', `${name} (${town}) wants access to the hotel dashboard.`, { application_id: id });
  return c.json({ id, status: 'pending' }, 201);
});

roles.get('/account/application', requireAuth, async (c) => {
  const app = await c.env.DB.prepare('SELECT * FROM applications WHERE user_id = ? ORDER BY created_at DESC LIMIT 1').bind(c.get('user').id).first<any>();
  return c.json({ application: app ?? null, ...(app ? await docsFor(c.env.DB, 'application', app.id) : {}) });
});

// The old one-tap upgrade is gone: access is now granted by an admin.
roles.post('/account/become-business', requireAuth, (c) => fail(c, 403, 'Apply for hotel access and an admin will review it.'));

/** A fresh token after an admin changes someone's role (used when the app refreshes its session). */
roles.get('/me/session', requireAuth, async (c) => {
  const u = await c.env.DB.prepare('SELECT id, email, full_name, phone, role FROM users WHERE id = ?').bind(c.get('user').id).first<any>();
  if (!u) return fail(c, 404, 'Account not found.');
  const token = await signJwt({ sub: u.id, role: u.role }, c.env.JWT_SECRET);
  return c.json({ token, user: { ...u, ...(await accountInfo(c.env.DB, u)) } });
});

adminRoles.get('/applications', async (c) => {
  const status = c.req.query('status');
  const where = ['pending', 'approved', 'rejected'].includes(status ?? '') ? 'WHERE a.status = ?' : '';
  const stmt = c.env.DB.prepare(
    `SELECT a.*, u.full_name, u.email FROM applications a JOIN users u ON u.id = a.user_id ${where}
     ORDER BY (a.status = 'pending') DESC, a.created_at DESC LIMIT 100`,
  );
  const { results } = await (where ? stmt.bind(status) : stmt).all<any>();
  for (const a of results) Object.assign(a, await docsFor(c.env.DB, 'application', a.id));
  return c.json({ applications: results });
});

adminRoles.post('/applications/:id/review', async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const approve = b?.approve === true;
  const reason = b?.reason ? String(b.reason).trim().slice(0, 300) : null;
  const a = await c.env.DB.prepare('SELECT * FROM applications WHERE id = ?').bind(c.req.param('id')).first<any>();
  if (!a) return fail(c, 404, 'Application not found.');
  if (a.status !== 'pending') return fail(c, 409, 'This application was already reviewed.');
  if (!approve && !reason) return fail(c, 400, 'Say why it was not approved, so the applicant knows what to fix.');
  if (approve) {
    const { missing } = await docsFor(c.env.DB, 'application', a.id);
    if (missing.length) return fail(c, 400, `Documents missing: ${missing.map((k) => KIND_LABEL[k]).join(', ')}. Ask the applicant to upload them first.`);
  }
  const actor = c.get('user').id;
  const stmts = [
    c.env.DB.prepare(`UPDATE applications SET status = ?, reason = ?, reviewed_by = ?, reviewed_at = ? WHERE id = ? AND status = 'pending'`)
      .bind(approve ? 'approved' : 'rejected', reason, actor, Date.now(), a.id),
    audit(c.env.DB, actor, approve ? 'application.approve' : 'application.reject', 'application', a.id, { user: a.user_id, reason }),
  ];
  // Only a traveller account is upgraded. An admin account is never touched.
  if (approve) stmts.push(c.env.DB.prepare(`UPDATE users SET role = 'business' WHERE id = ? AND role = 'traveller'`).bind(a.user_id));
  await c.env.DB.batch(stmts);
  await notify(c.env.DB, a.user_id, 'application_review', approve ? 'Hotel access approved' : 'Application not approved',
    approve ? 'You can now sign in to your hotel dashboard and add your property.' : `Your application was not approved${reason ? `: ${reason}` : '.'}`,
    { application_id: a.id });
  return c.json({ status: approve ? 'approved' : 'rejected' });
});

// --------------------------------------------------------------- destination photos
adminRoles.get('/destinations', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.county, COUNT(*) AS properties, d.image_url, d.caption
     FROM properties p LEFT JOIN destination_images d ON d.county = p.county WHERE p.status = 'active'
     GROUP BY p.county ORDER BY properties DESC`,
  ).all<any>();
  return c.json({ destinations: results });
});

adminRoles.put('/destinations/:county/image', async (c) => {
  const county = decodeURIComponent(c.req.param('county')!).trim();
  const exists = await c.env.DB.prepare('SELECT 1 FROM properties WHERE county = ? LIMIT 1').bind(county).first();
  if (!exists) return fail(c, 404, 'No property is listed in that county yet.');
  const type = c.req.header('Content-Type') ?? '';
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return fail(c, 415, 'Upload a JPEG, PNG or WebP image.');
  const data = await c.req.arrayBuffer();
  if (data.byteLength > 5 * 1024 * 1024) return fail(c, 413, 'Images must be under 5 MB.');
  if (!looksLikeImage(data, type)) return fail(c, 415, 'That file is not a valid image.');
  const caption = c.req.query('caption') ? c.req.query('caption')!.trim().slice(0, 80) : null;
  const key = `destinations/${newId()}`;
  await c.env.MEDIA.put(key, data, { httpMetadata: { contentType: type } });
  const url = `${c.env.PUBLIC_API_URL.replace(/\/+$/, '')}/media/${key}`;
  await c.env.DB.prepare(
    `INSERT INTO destination_images (county, image_url, caption, updated_at) VALUES (?,?,?,?)
     ON CONFLICT(county) DO UPDATE SET image_url = excluded.image_url, caption = excluded.caption, updated_at = excluded.updated_at`,
  ).bind(county, url, caption, Date.now()).run();
  return c.json({ url, caption });
});

adminRoles.delete('/destinations/:county/image', async (c) => {
  await c.env.DB.prepare('DELETE FROM destination_images WHERE county = ?').bind(decodeURIComponent(c.req.param('county')!).trim()).run();
  return c.json({ ok: true });
});

// --------------------------------------------------------------- passwords
async function codeHash(code: string, userId: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`${code}:${userId}`));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Step 1 of "forgot password": email a 6-digit code (and SMS it when the person has a phone on file). */
roles.post('/auth/forgot', async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const email = String(b?.email ?? '').trim().toLowerCase();
  // The same answer is given whether or not the account exists, so this cannot be used to find accounts.
  const generic = { ok: true, message: 'If that email has an account, we sent a 6-digit code. It works for 15 minutes.' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return c.json(generic);
  const u = await c.env.DB.prepare('SELECT id, phone, email FROM users WHERE email = ?').bind(email).first<any>();
  if (!u) return c.json(generic);
  const recent = await c.env.DB.prepare('SELECT created_at FROM password_resets WHERE user_id = ?').bind(u.id).first<any>();
  if (recent && Date.now() - recent.created_at < 60_000) return c.json(generic);
  const code = String(100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000));
  await c.env.DB.prepare(
    `INSERT INTO password_resets (user_id, code_hash, expires_at, attempts, created_at) VALUES (?,?,?,0,?)
     ON CONFLICT(user_id) DO UPDATE SET code_hash = excluded.code_hash, expires_at = excluded.expires_at, attempts = 0, created_at = excluded.created_at`,
  ).bind(u.id, await codeHash(code, u.id), Date.now() + 15 * 60_000, Date.now()).run();
  const text = `Your KenyaStay password reset code is ${code}. It works for 15 minutes. If you did not ask for it, ignore this message.`;
  const jobs: Promise<unknown>[] = [];
  if (emailEnabled(c.env)) jobs.push(sendEmail(c.env, u.email, 'Your password reset code', text));
  if (u.phone && smsEnabled(c.env)) jobs.push(sendSms(c.env, u.phone, text));
  await Promise.allSettled(jobs);
  // In local mock mode there is no email or SMS, so the code is returned to make testing possible. Never in production.
  return c.json(c.env.MPESA_ENV === 'mock' ? { ...generic, dev_code: code } : generic);
});

/** Step 2: the code plus a new password. */
roles.post('/auth/reset', async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const email = String(b?.email ?? '').trim().toLowerCase();
  const code = String(b?.code ?? '').trim();
  const password = String(b?.password ?? '');
  if (password.length < 8) return fail(c, 400, 'Password must be at least 8 characters.');
  const bad = () => fail(c, 400, 'That code is wrong or has expired. Ask for a new one.');
  const u = await c.env.DB.prepare('SELECT id FROM users WHERE email = ?').bind(email).first<any>();
  if (!u || !/^\d{6}$/.test(code)) return bad();
  const r = await c.env.DB.prepare('SELECT code_hash, expires_at, attempts FROM password_resets WHERE user_id = ?').bind(u.id).first<any>();
  if (!r || r.expires_at < Date.now() || r.attempts >= 5) return bad();
  if (!safeEqual(await codeHash(code, u.id), r.code_hash)) {
    await c.env.DB.prepare('UPDATE password_resets SET attempts = attempts + 1 WHERE user_id = ?').bind(u.id).run();
    return bad();
  }
  const { hash, salt } = await hashPassword(password);
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').bind(hash, salt, u.id),
    c.env.DB.prepare('DELETE FROM password_resets WHERE user_id = ?').bind(u.id),
  ]);
  return c.json({ ok: true });
});

/** Change the password while signed in. */
roles.post('/account/change-password', requireAuth, async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const next = String(b?.new_password ?? '');
  if (next.length < 8) return fail(c, 400, 'The new password must be at least 8 characters.');
  const u = await c.env.DB.prepare('SELECT password_hash, salt FROM users WHERE id = ?').bind(c.get('user').id).first<any>();
  if (!u) return fail(c, 404, 'Account not found.');
  const { hash: cur } = await hashPassword(String(b?.current_password ?? ''), u.salt);
  if (!safeEqual(cur, u.password_hash)) return fail(c, 400, 'Your current password is not right.');
  const { hash, salt } = await hashPassword(next);
  await c.env.DB.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE id = ?').bind(hash, salt, c.get('user').id).run();
  return c.json({ ok: true });
});

/** Update name and phone. */
roles.put('/account/profile', requireAuth, async (c) => {
  const b = (await c.req.json().catch(() => null)) as any;
  const name = String(b?.full_name ?? '').trim();
  const phone = b?.phone ? normalizeKenyanPhone(String(b.phone)) : null;
  if (name.length < 2 || name.length > 80) return fail(c, 400, 'Enter your full name.');
  if (b?.phone && !phone) return fail(c, 400, 'Enter a valid Kenyan phone number.');
  await c.env.DB.prepare('UPDATE users SET full_name = ?, phone = ? WHERE id = ?').bind(name, phone, c.get('user').id).run();
  return c.json({ ok: true, full_name: name, phone });
});
