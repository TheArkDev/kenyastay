// Room plans: owners draw floors and rooms on a grid; guests pick the exact room they want.
import { Hono } from 'hono';
import { AppEnv, newId, parseJson, todayNairobi } from './lib';
import { Ctx, audit, fail } from './shared';

const ACTIVE_RES = `(r.status IN ('confirmed','checked_in') OR (r.status = 'awaiting_payment' AND r.hold_expires_at > ?))`;

/** True when the bytes really look like the image type the client claimed. */
export function looksLikeImage(buf: ArrayBuffer, type: string): boolean {
  const b = new Uint8Array(buf.slice(0, 12));
  if (type === 'image/jpeg') return b[0] === 0xff && b[1] === 0xd8;
  if (type === 'image/png') return b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47;
  if (type === 'image/webp') return b[0] === 0x52 && b[1] === 0x49 && b[8] === 0x57 && b[9] === 0x45;
  return false;
}

function chunk<T>(a: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < a.length; i += n) out.push(a.slice(i, i + n));
  return out;
}

/** Units of a property that are held or booked on at least one night in [ci, co). */
export async function takenUnits(db: D1Database, propertyId: string, ci: string, co: string, excludeReservation?: string): Promise<Set<string>> {
  const { results } = await db.prepare(
    `SELECT DISTINCT un.unit_id FROM unit_nights un
     JOIN reservations r ON r.id = un.reservation_id
     JOIN units u ON u.id = un.unit_id
     WHERE u.property_id = ? AND un.night >= ? AND un.night < ? AND r.id != ? AND ${ACTIVE_RES}`,
  ).bind(propertyId, ci, co, excludeReservation ?? '', Date.now()).all<{ unit_id: string }>();
  return new Set(results.map((r) => r.unit_id));
}

export function releaseUnits(db: D1Database, reservationId: string) {
  return db.prepare('DELETE FROM unit_nights WHERE reservation_id = ?').bind(reservationId);
}

/** Statements that lock specific units for each night of a stay. Fails the whole batch on a clash. */
export function lockUnitStatements(db: D1Database, unitIds: string[], reservationId: string, ci: string, co: string, ignoreClash = false) {
  return unitIds.map((uid) =>
    db.prepare(
      `INSERT ${ignoreClash ? 'OR IGNORE ' : ''}INTO unit_nights (unit_id, night, reservation_id)
       WITH RECURSIVE n(d) AS (SELECT ?1 UNION ALL SELECT date(d, '+1 day') FROM n WHERE date(d, '+1 day') < ?2)
       SELECT ?3, d, ?4 FROM n WHERE EXISTS (SELECT 1 FROM reservations WHERE id = ?4)`,
    ).bind(ci, co, uid, reservationId),
  );
}

/** Removes locks held by reservations that no longer count (cancelled, expired, unpaid and timed out). */
export function cleanupStaleLocks(db: D1Database, propertyId: string) {
  return db.prepare(
    `DELETE FROM unit_nights WHERE unit_id IN (SELECT id FROM units WHERE property_id = ?1) AND reservation_id IN (
       SELECT id FROM reservations WHERE status IN ('cancelled','expired','refund_pending','refunded')
          OR (status = 'awaiting_payment' AND hold_expires_at <= ?2
              AND NOT EXISTS (SELECT 1 FROM payments p WHERE p.reservation_id = reservations.id AND p.status = 'pending' AND p.created_at > ?3)))`,
  ).bind(propertyId, Date.now(), Date.now() - 5 * 60_000);
}

export async function loadLayout(db: D1Database, propertyId: string, dates?: { ci: string; co: string }) {
  const { results: floors } = await db.prepare('SELECT * FROM floors WHERE property_id = ? ORDER BY sort, name').bind(propertyId).all<any>();
  const { results: units } = await db.prepare(
    'SELECT * FROM units WHERE property_id = ? AND active = 1 ORDER BY gy, gx',
  ).bind(propertyId).all<any>();
  const taken = dates ? await takenUnits(db, propertyId, dates.ci, dates.co) : new Set<string>();
  return floors.map((f) => ({
    id: f.id,
    name: f.name,
    cols: f.grid_cols,
    rows: f.grid_rows,
    plan_url: f.plan_url,
    cells: units.filter((u) => u.floor_id === f.id).map((u) => ({
      id: u.id,
      kind: u.kind,
      style: u.kind === 'mark' ? (u.style ?? 'label') : null,
      label: u.label,
      col: u.gx,
      row: u.gy,
      w: u.gw,
      h: u.gh,
      room_type_id: u.room_type_id,
      description: u.description ?? null,
      price_delta: u.price_delta ?? 0,
      images: parseJson<string[]>(u.images, []),
      ...(u.kind === 'unit' && dates ? { status: taken.has(u.id) ? 'taken' : 'free' } : {}),
    })),
  }));
}

// ------------------------------------------------------------------ guests
export const layoutPublic = new Hono<AppEnv>();

layoutPublic.get('/properties/:id/layout', async (c) => {
  const id = c.req.param('id') as string;
  const p = await c.env.DB.prepare(`SELECT id FROM properties WHERE id = ? AND status = 'active'`).bind(id).first();
  if (!p) return fail(c, 404, 'Property not found.');
  const ci = c.req.query('check_in'), co = c.req.query('check_out');
  const dates = ci && co && /^\d{4}-\d{2}-\d{2}$/.test(ci) && /^\d{4}-\d{2}-\d{2}$/.test(co) && co > ci ? { ci, co } : undefined;
  return c.json({ floors: await loadLayout(c.env.DB, id, dates) });
});

// ------------------------------------------------------------------ owners
export const bizLayout = new Hono<AppEnv>();

async function ownedProperty(c: Ctx, id: string) {
  const user = c.get('user');
  const p = await c.env.DB.prepare('SELECT id, owner_id FROM properties WHERE id = ?').bind(id).first<any>();
  return p && (user.role === 'admin' || p.owner_id === user.id) ? p : null;
}

bizLayout.get('/properties/:id/layout', async (c) => {
  const p = await ownedProperty(c, c.req.param('id') as string);
  if (!p) return fail(c, 404, 'Property not found.');
  const { results: rts } = await c.env.DB.prepare('SELECT id, name FROM room_types WHERE property_id = ? ORDER BY base_price').bind(p.id).all<any>();
  return c.json({ floors: await loadLayout(c.env.DB, p.id), room_types: rts });
});

type CellIn = { style: string | null; price_delta: number; description: string | null; id?: string; kind: 'unit' | 'mark'; label: string; col: number; row: number; w: number; h: number; room_type_id: string | null };
type FloorIn = { id?: string; name: string; cols: number; rows: number; cells: CellIn[] };

bizLayout.put('/properties/:id/layout', async (c) => {
  const user = c.get('user');
  const p = await ownedProperty(c, c.req.param('id') as string);
  if (!p) return fail(c, 404, 'Property not found.');
  const body = (await c.req.json().catch(() => null)) as any;
  if (!Array.isArray(body?.floors)) return fail(c, 400, 'Send the floors of your plan.');
  if (body.floors.length > 10) return fail(c, 400, 'A plan can have up to 10 floors.');

  const db = c.env.DB;
  const { results: rts } = await db.prepare('SELECT id FROM room_types WHERE property_id = ?').bind(p.id).all<any>();
  const rtIds = new Set(rts.map((r) => r.id));
  const { results: oldFloors } = await db.prepare('SELECT id FROM floors WHERE property_id = ?').bind(p.id).all<any>();
  const { results: oldUnits } = await db.prepare('SELECT id, label, room_type_id FROM units WHERE property_id = ?').bind(p.id).all<any>();
  const oldFloorIds = new Set(oldFloors.map((f) => f.id));
  const oldUnitMap = new Map(oldUnits.map((u) => [u.id, u]));

  const floors: FloorIn[] = [];
  const labels = new Set<string>();
  const seenUnitIds = new Set<string>();
  let total = 0;
  for (const f of body.floors) {
    const name = String(f?.name ?? '').trim();
    const cols = Number(f?.cols), rows = Number(f?.rows);
    if (name.length < 1 || name.length > 30) return fail(c, 400, 'Each floor needs a name of up to 30 characters.');
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 1 || rows < 1 || cols > 24 || rows > 24) return fail(c, 400, `Floor "${name}": the grid can be up to 24 by 24.`);
    if (f.id && !oldFloorIds.has(f.id)) return fail(c, 400, 'Unknown floor. Reload the plan and try again.');
    const cells: CellIn[] = [];
    const occupied = new Set<string>();
    for (const x of Array.isArray(f.cells) ? f.cells : []) {
      const kind = x?.kind === 'mark' ? 'mark' : 'unit';
      const label = String(x?.label ?? '').trim();
      const col = Number(x?.col), row = Number(x?.row), w = Number(x?.w ?? 1), h = Number(x?.h ?? 1);
      if (label.length < 1 || label.length > 20) return fail(c, 400, `Floor "${name}": every room needs a label of up to 20 characters.`);
      if (![col, row, w, h].every(Number.isInteger) || col < 0 || row < 0 || w < 1 || h < 1 || w > 4 || h > 4) return fail(c, 400, `Floor "${name}": "${label}" has a bad position or size.`);
      if (col + w > cols || row + h > rows) return fail(c, 400, `Floor "${name}": "${label}" is outside the grid.`);
      for (let i = col; i < col + w; i++) for (let j = row; j < row + h; j++) {
        const k = `${i},${j}`;
        if (occupied.has(k)) return fail(c, 400, `Floor "${name}": "${label}" overlaps another room.`);
        occupied.add(k);
      }
      let rt: string | null = null;
      if (kind === 'unit') {
        rt = String(x?.room_type_id ?? '');
        if (!rtIds.has(rt)) return fail(c, 400, `"${label}": choose a room type for it.`);
        const key = label.toLowerCase();
        if (labels.has(key)) return fail(c, 400, `The name "${label}" is used twice. Room names must be unique.`);
        labels.add(key);
      }
      if (x.id) {
        if (!oldUnitMap.has(x.id)) return fail(c, 400, 'Unknown room. Reload the plan and try again.');
        if (seenUnitIds.has(x.id)) return fail(c, 400, 'Duplicate room in the plan.');
        seenUnitIds.add(x.id);
      }
      const style = kind === 'mark' ? (['gate', 'space'].includes(x?.style) ? String(x.style) : 'label') : null;
      const description = x?.description ? String(x.description).trim().slice(0, 300) || null : null;
      const delta = kind === 'unit' ? Math.round(Number(x?.price_delta ?? 0)) : 0;
      if (!Number.isFinite(delta) || Math.abs(delta) > 100000) return fail(c, 400, `"${label}": the price change must be between -100,000 and 100,000 KSh.`);
      cells.push({ style, id: x.id, kind, label, col, row, w, h, room_type_id: rt, description, price_delta: delta });
      total++;
    }
    floors.push({ id: f.id, name, cols, rows, cells });
  }
  if (total > 600) return fail(c, 400, 'A plan can have up to 600 rooms and markers.');

  // Rooms removed from the plan, or moved to another room type, must not have upcoming bookings.
  const changed: string[] = [];
  for (const [id, u] of oldUnitMap) {
    if (!seenUnitIds.has(id)) changed.push(id);
  }
  for (const f of floors) for (const x of f.cells) {
    if (x.id && oldUnitMap.get(x.id)!.room_type_id !== x.room_type_id) changed.push(x.id);
  }
  const today = todayNairobi();
  for (const part of chunk(changed, 80)) {
    const blocked = await db.prepare(
      `SELECT DISTINCT u.label FROM unit_nights un JOIN reservations r ON r.id = un.reservation_id JOIN units u ON u.id = un.unit_id
       WHERE un.unit_id IN (${part.map(() => '?').join(',')}) AND un.night >= ? AND ${ACTIVE_RES} LIMIT 3`,
    ).bind(...part, today, Date.now()).all<{ label: string }>();
    if (blocked.results.length) {
      return fail(c, 409, `You cannot remove or change ${blocked.results.map((b) => b.label).join(', ')} because it has upcoming bookings.`);
    }
  }

  // Build the write.
  const stmts: D1PreparedStatement[] = [];
  for (const part of chunk(changed, 80)) {
    const ph = part.map(() => '?').join(',');
    stmts.push(db.prepare(`DELETE FROM unit_nights WHERE unit_id IN (${ph})`).bind(...part));
  }
  const removed = [...oldUnitMap.keys()].filter((id) => !seenUnitIds.has(id));
  for (const part of chunk(removed, 80)) {
    stmts.push(db.prepare(`DELETE FROM units WHERE id IN (${part.map(() => '?').join(',')})`).bind(...part));
  }
  const keepFloors = floors.filter((f) => f.id).map((f) => f.id!);
  for (const id of oldFloorIds) {
    if (!keepFloors.includes(id)) stmts.push(db.prepare('DELETE FROM floors WHERE id = ?').bind(id));
  }
  const unitRows: unknown[][] = [];
  floors.forEach((f, i) => {
    f.id = f.id ?? newId();
    stmts.push(
      db.prepare(
        `INSERT INTO floors (id, property_id, name, sort, grid_cols, grid_rows) VALUES (?,?,?,?,?,?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, sort = excluded.sort, grid_cols = excluded.grid_cols, grid_rows = excluded.grid_rows`,
      ).bind(f.id, p.id, f.name, i, f.cols, f.rows),
    );
    for (const x of f.cells) {
      unitRows.push([x.id ?? newId(), p.id, f.id, x.room_type_id, x.kind, x.label, x.col, x.row, x.w, x.h, x.description, x.price_delta, x.style]);
    }
  });
  for (const part of chunk(unitRows, 7)) {
    stmts.push(
      db.prepare(
        `INSERT INTO units (id, property_id, floor_id, room_type_id, kind, label, gx, gy, gw, gh, description, price_delta, style) VALUES ${part.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')}
         ON CONFLICT(id) DO UPDATE SET floor_id = excluded.floor_id, room_type_id = excluded.room_type_id, kind = excluded.kind,
           label = excluded.label, gx = excluded.gx, gy = excluded.gy, gw = excluded.gw, gh = excluded.gh,
           description = excluded.description, price_delta = excluded.price_delta, style = excluded.style`,
      ).bind(...part.flat()),
    );
  }
  // Room types that use the plan sell exactly as many rooms as are drawn.
  stmts.push(
    db.prepare(
      `UPDATE room_types SET units = (SELECT COUNT(*) FROM units u WHERE u.room_type_id = room_types.id AND u.kind = 'unit' AND u.active = 1)
       WHERE property_id = ? AND EXISTS (SELECT 1 FROM units u WHERE u.room_type_id = room_types.id AND u.kind = 'unit')`,
    ).bind(p.id),
  );
  stmts.push(audit(db, user.id, 'layout.update', 'property', p.id, { floors: floors.length, cells: total }));
  await db.batch(stmts);

  const { results: rt2 } = await db.prepare('SELECT id, name FROM room_types WHERE property_id = ? ORDER BY base_price').bind(p.id).all<any>();
  return c.json({ floors: await loadLayout(db, p.id), room_types: rt2 });
});

/** Upload a photo of the floor plan for reference (raw image bytes). */
bizLayout.put('/floors/:id/plan', async (c) => {
  const f = await c.env.DB.prepare('SELECT id, property_id, plan_url FROM floors WHERE id = ?').bind(c.req.param('id')).first<any>();
  if (!f || !(await ownedProperty(c, f.property_id))) return fail(c, 404, 'Floor not found.');
  const type = c.req.header('Content-Type') ?? '';
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return fail(c, 415, 'Upload a JPEG, PNG or WebP image.');
  const data = await c.req.arrayBuffer();
  if (data.byteLength > 5 * 1024 * 1024) return fail(c, 413, 'Images must be under 5 MB.');
  if (!looksLikeImage(data, type)) return fail(c, 415, 'That file is not a valid image.');
  const key = `properties/${f.property_id}/plans/${newId()}`;
  await c.env.MEDIA.put(key, data, { httpMetadata: { contentType: type } });
  const url = `${c.env.PUBLIC_API_URL.replace(/\/+$/, '')}/media/${key}`;
  await c.env.DB.prepare('UPDATE floors SET plan_url = ? WHERE id = ?').bind(url, f.id).run();
  if (f.plan_url && String(f.plan_url).includes('/media/')) {
    const old = decodeURIComponent(String(f.plan_url).split('/media/')[1]);
    if (old.startsWith(`properties/${f.property_id}/plans/`)) await c.env.MEDIA.delete(old);
  }
  return c.json({ url }, 201);
});

bizLayout.delete('/floors/:id/plan', async (c) => {
  const f = await c.env.DB.prepare('SELECT id, property_id, plan_url FROM floors WHERE id = ?').bind(c.req.param('id')).first<any>();
  if (!f || !(await ownedProperty(c, f.property_id))) return fail(c, 404, 'Floor not found.');
  await c.env.DB.prepare('UPDATE floors SET plan_url = NULL WHERE id = ?').bind(f.id).run();
  if (f.plan_url && String(f.plan_url).includes('/media/')) {
    const old = decodeURIComponent(String(f.plan_url).split('/media/')[1]);
    if (old.startsWith(`properties/${f.property_id}/plans/`)) await c.env.MEDIA.delete(old);
  }
  return c.json({ ok: true });
});

// --------------------------------------------------- photos of rooms and room types
const MAX_PHOTOS = 8;

async function addPhoto(c: Ctx, table: 'units' | 'room_types', row: any) {
  const type = c.req.header('Content-Type') ?? '';
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(type)) return fail(c, 415, 'Upload a JPEG, PNG or WebP image.');
  const images = parseJson<string[]>(row.images, []);
  if (images.length >= MAX_PHOTOS) return fail(c, 409, `You can add up to ${MAX_PHOTOS} photos.`);
  const data = await c.req.arrayBuffer();
  if (data.byteLength > 5 * 1024 * 1024) return fail(c, 413, 'Images must be under 5 MB.');
  if (!looksLikeImage(data, type)) return fail(c, 415, 'That file is not a valid image.');
  const key = `properties/${row.property_id}/rooms/${newId()}`;
  await c.env.MEDIA.put(key, data, { httpMetadata: { contentType: type } });
  const url = `${c.env.PUBLIC_API_URL.replace(/\/+$/, '')}/media/${key}`;
  const next = [...images, url];
  await c.env.DB.prepare(`UPDATE ${table} SET images = ? WHERE id = ?`).bind(JSON.stringify(next), row.id).run();
  return c.json({ url, images: next }, 201);
}

async function removePhoto(c: Ctx, table: 'units' | 'room_types', row: any) {
  const b = (await c.req.json().catch(() => null)) as any;
  const url = String(b?.url ?? '');
  const images = parseJson<string[]>(row.images, []);
  if (!images.includes(url)) return fail(c, 404, 'Photo not found.');
  const next = images.filter((u) => u !== url);
  await c.env.DB.prepare(`UPDATE ${table} SET images = ? WHERE id = ?`).bind(JSON.stringify(next), row.id).run();
  const key = url.includes('/media/') ? decodeURIComponent(url.split('/media/')[1]) : '';
  if (key.startsWith(`properties/${row.property_id}/rooms/`)) await c.env.MEDIA.delete(key);
  return c.json({ images: next });
}

async function ownedRow(c: Ctx, table: 'units' | 'room_types') {
  const row = await c.env.DB.prepare(`SELECT * FROM ${table} WHERE id = ?`).bind(c.req.param('id')).first<any>();
  return row && (await ownedProperty(c, row.property_id)) ? row : null;
}

bizLayout.put('/units/:id/images', async (c) => {
  const row = await ownedRow(c, 'units');
  return row ? addPhoto(c, 'units', row) : fail(c, 404, 'Room not found.');
});
bizLayout.delete('/units/:id/images', async (c) => {
  const row = await ownedRow(c, 'units');
  return row ? removePhoto(c, 'units', row) : fail(c, 404, 'Room not found.');
});
bizLayout.put('/rooms/:id/images', async (c) => {
  const row = await ownedRow(c, 'room_types');
  return row ? addPhoto(c, 'room_types', row) : fail(c, 404, 'Room type not found.');
});
bizLayout.delete('/rooms/:id/images', async (c) => {
  const row = await ownedRow(c, 'room_types');
  return row ? removePhoto(c, 'room_types', row) : fail(c, 404, 'Room type not found.');
});
