// Verification documents for hotel applications and corporate accounts.
import { Hono } from 'hono';
import { AppEnv, newId, signJwt, verifyJwt } from './lib';
import { fail, requireAuth, requireRole } from './shared';
import { looksLikeImage } from './layout';

export const documents = new Hono<AppEnv>();
export const adminDocuments = new Hono<AppEnv>();
adminDocuments.use('*', requireRole('admin'));

export type OwnerKind = 'application' | 'company';

/** What must be on file before an admin can approve. */
export const REQUIRED: Record<OwnerKind, string[]> = {
  application: ['business_permit', 'national_id'],
  company: ['company_cert', 'kra_pin'],
};
export const KIND_LABEL: Record<string, string> = {
  business_permit: 'Business permit or registration',
  national_id: 'National ID or passport',
  company_cert: 'Certificate of incorporation',
  kra_pin: 'KRA PIN certificate',
  other: 'Other supporting document',
};
const ALLOWED: Record<OwnerKind, string[]> = {
  application: ['business_permit', 'national_id', 'kra_pin', 'other'],
  company: ['company_cert', 'kra_pin', 'national_id', 'other'],
};
const MAX_BYTES = 5 * 1024 * 1024;

/** Documents on file for one owner (no file contents). */
export async function docsFor(db: D1Database, kind: OwnerKind, id: string) {
  const { results } = await db.prepare('SELECT id, kind, mime, size, created_at FROM verification_docs WHERE owner_kind = ? AND owner_id = ? ORDER BY created_at').bind(kind, id).all<any>();
  const have = new Set(results.map((d: any) => d.kind));
  return { documents: results, missing: REQUIRED[kind].filter((k) => !have.has(k)) };
}

/** Which of the owner's records the signed-in person may attach files to. */
async function ownedTarget(c: any, kind: OwnerKind, id: string | undefined) {
  const uid = c.get('user').id;
  if (kind === 'application') {
    return c.env.DB.prepare(`SELECT id FROM applications WHERE user_id = ? AND status = 'pending' AND (? IS NULL OR id = ?) ORDER BY created_at DESC LIMIT 1`).bind(uid, id ?? null, id ?? null).first();
  }
  return c.env.DB.prepare(`SELECT id FROM companies WHERE user_id = ? AND id = ? AND status IN ('pending','rejected')`).bind(uid, id ?? '').first();
}

documents.post('/account/documents', requireAuth, async (c) => {
  const kind = c.req.query('owner') as OwnerKind;
  if (kind !== 'application' && kind !== 'company') return fail(c, 400, 'Unknown document owner.');
  const docKind = c.req.query('kind') ?? '';
  if (!ALLOWED[kind].includes(docKind)) return fail(c, 400, 'Unknown document type.');
  const target = await ownedTarget(c, kind, c.req.query('owner_id'));
  if (!target) return fail(c, 404, kind === 'application' ? 'You have no application waiting for review.' : 'That company is not waiting for review.');
  const type = c.req.header('Content-Type') ?? '';
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return fail(c, 415, 'Upload a clear photo (JPEG, PNG or WebP).');
  const data = await c.req.arrayBuffer();
  if (data.byteLength > MAX_BYTES) return fail(c, 413, 'The photo must be under 5 MB.');
  if (!looksLikeImage(data, type)) return fail(c, 415, 'That file is not a valid image.');

  const existing = await c.env.DB.prepare('SELECT id, r2_key FROM verification_docs WHERE owner_kind = ? AND owner_id = ? AND kind = ?').bind(kind, target.id, docKind).all<any>();
  // One file per type, except "other" (up to 3).
  if (docKind === 'other' && existing.results.length >= 3) return fail(c, 409, 'You can add up to 3 other documents.');
  const id = newId();
  const key = `private/docs/${id}`;
  await c.env.MEDIA.put(key, data, { httpMetadata: { contentType: type } });
  const stmts = [c.env.DB.prepare('INSERT INTO verification_docs (id, owner_kind, owner_id, user_id, kind, mime, size, r2_key, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
    .bind(id, kind, target.id, c.get('user').id, docKind, type, data.byteLength, key, Date.now())];
  if (docKind !== 'other') for (const e of existing.results) stmts.push(c.env.DB.prepare('DELETE FROM verification_docs WHERE id = ?').bind(e.id));
  await c.env.DB.batch(stmts);
  if (docKind !== 'other') await Promise.all(existing.results.map((e: any) => c.env.MEDIA.delete(e.r2_key)));
  return c.json({ id, ...(await docsFor(c.env.DB, kind, target.id)) }, 201);
});

documents.get('/account/documents', requireAuth, async (c) => {
  const kind = c.req.query('owner') as OwnerKind;
  if (kind !== 'application' && kind !== 'company') return fail(c, 400, 'Unknown document owner.');
  const own = kind === 'application'
    ? await c.env.DB.prepare('SELECT id FROM applications WHERE user_id = ? AND (? IS NULL OR id = ?) ORDER BY created_at DESC LIMIT 1').bind(c.get('user').id, c.req.query('owner_id') ?? null, c.req.query('owner_id') ?? null).first<any>()
    : await c.env.DB.prepare('SELECT id FROM companies WHERE user_id = ? AND id = ?').bind(c.get('user').id, c.req.query('owner_id') ?? '').first<any>();
  if (!own) return c.json({ documents: [], missing: REQUIRED[kind] });
  return c.json(await docsFor(c.env.DB, kind, own.id));
});

documents.delete('/account/documents/:id', requireAuth, async (c) => {
  const d = await c.env.DB.prepare('SELECT id, r2_key, owner_kind, owner_id FROM verification_docs WHERE id = ? AND user_id = ?').bind(c.req.param('id'), c.get('user').id).first<any>();
  if (!d) return fail(c, 404, 'Document not found.');
  const open = d.owner_kind === 'application'
    ? await c.env.DB.prepare(`SELECT 1 FROM applications WHERE id = ? AND status = 'pending'`).bind(d.owner_id).first()
    : await c.env.DB.prepare(`SELECT 1 FROM companies WHERE id = ? AND status IN ('pending','rejected')`).bind(d.owner_id).first();
  if (!open) return fail(c, 409, 'This was already reviewed, so documents can no longer be changed.');
  await c.env.DB.prepare('DELETE FROM verification_docs WHERE id = ?').bind(d.id).run();
  await c.env.MEDIA.delete(d.r2_key);
  return c.json({ ok: true });
});

// ---- admin
adminDocuments.get('/documents', async (c) => {
  const kind = c.req.query('owner') as OwnerKind;
  if (kind !== 'application' && kind !== 'company') return fail(c, 400, 'Unknown document owner.');
  return c.json(await docsFor(c.env.DB, kind, c.req.query('owner_id') ?? ''));
});

/** A link that opens one file for five minutes. Files are never public. */
adminDocuments.post('/documents/:id/link', async (c) => {
  const d = await c.env.DB.prepare('SELECT id FROM verification_docs WHERE id = ?').bind(c.req.param('id')).first<any>();
  if (!d) return fail(c, 404, 'Document not found.');
  const t = await signJwt({ doc: d.id, purpose: 'doc-view' }, c.env.JWT_SECRET, 300);
  return c.json({ url: `${new URL(c.req.url).origin}/doc-file/${d.id}?t=${t}` });
});

documents.get('/doc-file/:id', async (c) => {
  const p = await verifyJwt(c.req.query('t') ?? '', c.env.JWT_SECRET);
  if (!p || p.purpose !== 'doc-view' || p.doc !== c.req.param('id')) return fail(c, 403, 'This link has expired.');
  const d = await c.env.DB.prepare('SELECT r2_key, mime FROM verification_docs WHERE id = ?').bind(c.req.param('id')).first<any>();
  const obj = d ? await c.env.MEDIA.get(d.r2_key) : null;
  if (!obj) return fail(c, 404, 'Not found.');
  return new Response(obj.body, {
    headers: {
      'Content-Type': d.mime,
      'Cache-Control': 'private, no-store',
      'Content-Disposition': 'inline',
      'X-Content-Type-Options': 'nosniff',
    },
  });
});
