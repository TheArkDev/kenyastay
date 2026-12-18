// Shared helpers: types, crypto (JWT + password hashing), dates, availability.

export interface Env {
  DB: D1Database;
  MEDIA: R2Bucket;
  JWT_SECRET: string;
  MPESA_ENV: string; // mock | sandbox | production
  MPESA_CONSUMER_KEY?: string;
  MPESA_CONSUMER_SECRET?: string;
  MPESA_SHORTCODE?: string;
  MPESA_PASSKEY?: string;
  MPESA_CALLBACK_TOKEN?: string;
  COMMISSION_RATE: string;
  HOLD_MINUTES: string;
  PUBLIC_API_URL: string;
  // M-Pesa B2C (refunds and owner payouts)
  MPESA_INITIATOR_NAME?: string;
  MPESA_SECURITY_CREDENTIAL?: string;
  AUTO_REFUNDS?: string; // "on" sends refunds automatically
  // Push (Firebase Cloud Messaging, HTTP v1)
  FCM_SERVICE_ACCOUNT?: string; // the service account JSON, as one secret
  // SMS (Africa's Talking)
  AT_USERNAME?: string;
  AT_API_KEY?: string;
  AT_SENDER_ID?: string;
  // Email (Resend)
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
  // Workers AI (natural-language search)
  AI?: { run(model: string, input: unknown): Promise<any> };
}

export type AuthUser = { id: string; role: string };
export type AppEnv = { Bindings: Env; Variables: { user: AuthUser } };

const enc = new TextEncoder();

// ---------- base64url ----------
function toB64Url(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function fromB64Url(str: string): Uint8Array {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  const bin = atob(str.replace(/-/g, '+').replace(/_/g, '/') + pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

// ---------- JWT (HS256) ----------
async function hmacKey(secret: string, usage: Array<'sign' | 'verify'>) {
  return crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, usage);
}

export async function signJwt(payload: Record<string, unknown>, secret: string, ttlSeconds = 60 * 60 * 24 * 30) {
  const header = toB64Url(enc.encode(JSON.stringify({ alg: 'HS256', typ: 'JWT' })));
  const body = toB64Url(
    enc.encode(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + ttlSeconds })),
  );
  const key = await hmacKey(secret, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(`${header}.${body}`)));
  return `${header}.${body}.${toB64Url(sig)}`;
}

export async function verifyJwt(token: string, secret: string): Promise<Record<string, any> | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const key = await hmacKey(secret, ['verify']);
  const ok = await crypto.subtle.verify(
    'HMAC',
    key,
    fromB64Url(parts[2]),
    enc.encode(`${parts[0]}.${parts[1]}`),
  );
  if (!ok) return null;
  const payload = JSON.parse(new TextDecoder().decode(fromB64Url(parts[1])));
  if (typeof payload.exp !== 'number' || payload.exp < Date.now() / 1000) return null;
  return payload;
}

// ---------- Password hashing (PBKDF2-SHA256; Workers caps iterations at 100k) ----------
export async function hashPassword(password: string, saltB64?: string) {
  const salt = saltB64 ? fromB64Url(saltB64) : crypto.getRandomValues(new Uint8Array(16));
  const keyMat = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 },
    keyMat,
    256,
  );
  return { hash: toB64Url(new Uint8Array(bits)), salt: toB64Url(salt) };
}

export function safeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

// ---------- IDs ----------
export const newId = () => crypto.randomUUID();
export function newReference(): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const bytes = crypto.getRandomValues(new Uint8Array(7));
  return 'KS-' + Array.from(bytes, (b) => alphabet[b % alphabet.length]).join('');
}

// ---------- Dates ----------
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
export function isValidDate(s: unknown): s is string {
  if (typeof s !== 'string' || !DATE_RE.test(s)) return false;
  const d = new Date(`${s}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === s;
}
/** Today's date in Nairobi (UTC+3). */
export function todayNairobi(): string {
  return new Date(Date.now() + 3 * 3600 * 1000).toISOString().slice(0, 10);
}
export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
export function nightsBetween(ci: string, co: string): number {
  return Math.round((Date.parse(`${co}T00:00:00Z`) - Date.parse(`${ci}T00:00:00Z`)) / 86400000);
}
export function stayDates(ci: string, co: string): string[] {
  const out: string[] = [];
  for (let d = ci; d < co; d = addDays(d, 1)) out.push(d);
  return out;
}

// ---------- Pricing ----------
type RoomPricing = { base_price: number; weekend_price: number | null };
/** Fri and Sat nights use the weekend rate when one is set. */
export function priceForStay(room: RoomPricing, ci: string, co: string): { total: number; perNight: number[] } {
  const perNight = stayDates(ci, co).map((d) => {
    const dow = new Date(`${d}T00:00:00Z`).getUTCDay(); // 5 = Fri, 6 = Sat
    return (dow === 5 || dow === 6) && room.weekend_price ? room.weekend_price : room.base_price;
  });
  return { total: perNight.reduce((a, b) => a + b, 0), perNight };
}

// ---------- Availability (read path) ----------
export type OverlapRow = { check_in: string; check_out: string; rooms: number };

/** Rooms still free for every night of the stay (minimum across nights). */
export function unitsFree(units: number, overlaps: OverlapRow[], ci: string, co: string): number {
  let minFree = units;
  for (const night of stayDates(ci, co)) {
    const booked = overlaps
      .filter((r) => r.check_in <= night && r.check_out > night)
      .reduce((sum, r) => sum + r.rooms, 0);
    minFree = Math.min(minFree, units - booked);
  }
  return Math.max(0, minFree);
}

/** Reservations that currently consume inventory: confirmed stays and unexpired checkout holds. */
export const ACTIVE_RESERVATION_SQL = `(status IN ('confirmed','checked_in') OR (status = 'awaiting_payment' AND hold_expires_at > ?))`;

export async function overlapsFor(
  db: D1Database,
  roomTypeIds: string[],
  ci: string,
  co: string,
  excludeReservationId = '',
): Promise<Map<string, OverlapRow[]>> {
  const map = new Map<string, OverlapRow[]>();
  if (roomTypeIds.length === 0) return map;
  const placeholders = roomTypeIds.map(() => '?').join(',');
  const { results } = await db
    .prepare(
      `SELECT room_type_id, check_in, check_out, rooms FROM reservations
       WHERE room_type_id IN (${placeholders}) AND check_in < ? AND check_out > ? AND id != ?
         AND ${ACTIVE_RESERVATION_SQL}`,
    )
    .bind(...roomTypeIds, co, ci, excludeReservationId, Date.now())
    .all<OverlapRow & { room_type_id: string }>();
  for (const r of results) {
    const list = map.get(r.room_type_id) ?? [];
    list.push(r);
    map.set(r.room_type_id, list);
  }
  return map;
}

// ---------- Misc ----------
/** Normalise Kenyan numbers (07xx, 01xx, +254, 254) to 2547XXXXXXXX / 2541XXXXXXXX. */
export function normalizeKenyanPhone(raw: string): string | null {
  const digits = String(raw ?? '').replace(/[\s\-()+]/g, '');
  let n: string;
  if (/^0[17]\d{8}$/.test(digits)) n = '254' + digits.slice(1);
  else if (/^254[17]\d{8}$/.test(digits)) n = digits;
  else if (/^[17]\d{8}$/.test(digits)) n = '254' + digits;
  else return null;
  return n;
}

export function parseJson<T>(s: string | null | undefined, fallback: T): T {
  try {
    return s ? (JSON.parse(s) as T) : fallback;
  } catch {
    return fallback;
  }
}
