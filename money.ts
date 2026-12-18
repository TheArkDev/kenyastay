// Money going out: M-Pesa B2C refunds to guests and payouts to owners.
// MPESA_ENV=mock pays instantly (for testing). sandbox/production call Daraja B2C and wait for its result callback.
import type { Env } from './lib';
import { newId } from './lib';
import { audit, notify } from './shared';

const BASE = { sandbox: 'https://sandbox.safaricom.co.ke', production: 'https://api.safaricom.co.ke' } as const;

export function b2cConfigured(env: Env): boolean {
  return env.MPESA_ENV === 'mock' || !!(env.MPESA_CONSUMER_KEY && env.MPESA_INITIATOR_NAME && env.MPESA_SECURITY_CREDENTIAL && env.MPESA_SHORTCODE);
}

async function token(env: Env, base: string) {
  const creds = btoa(`${env.MPESA_CONSUMER_KEY}:${env.MPESA_CONSUMER_SECRET}`);
  const res = await fetch(`${base}/oauth/v1/generate?grant_type=client_credentials`, { headers: { Authorization: `Basic ${creds}` } });
  if (!res.ok) throw new Error(`Daraja auth failed (${res.status})`);
  return ((await res.json()) as any).access_token as string;
}

type B2C = { phone: string; amount: number; originatorId: string; remarks: string };

async function b2cRequest(env: Env, a: B2C): Promise<{ conversationId: string }> {
  if (env.MPESA_ENV === 'mock') return { conversationId: `mock-${a.originatorId}` };
  const base = env.MPESA_ENV === 'production' ? BASE.production : BASE.sandbox;
  const cb = `${env.PUBLIC_API_URL.replace(/\/+$/, '')}/mpesa/b2c/%KIND%?token=${encodeURIComponent(env.MPESA_CALLBACK_TOKEN ?? '')}`;
  const res = await fetch(`${base}/mpesa/b2c/v3/paymentrequest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await token(env, base)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      OriginatorConversationID: a.originatorId,
      InitiatorName: env.MPESA_INITIATOR_NAME,
      SecurityCredential: env.MPESA_SECURITY_CREDENTIAL,
      CommandID: 'BusinessPayment',
      Amount: Math.round(a.amount),
      PartyA: env.MPESA_SHORTCODE,
      PartyB: a.phone,
      Remarks: a.remarks.slice(0, 100),
      QueueTimeOutURL: cb.replace('%KIND%', 'timeout'),
      ResultURL: cb.replace('%KIND%', 'result'),
      Occasion: 'KenyaStay',
    }),
  });
  const j = (await res.json()) as any;
  if (!res.ok || String(j.ResponseCode) !== '0') throw new Error(j.errorMessage || j.ResponseDescription || 'B2C request rejected');
  return { conversationId: j.ConversationID };
}

/** Creates a disbursement row and sends it. In mock mode it completes at once. */
async function disburse(env: Env, kind: 'refund' | 'payout', refId: string, phone: string, amount: number, remarks: string) {
  const id = newId();
  const originator = newId();
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO disbursements (id, kind, ref_id, phone, amount, status, originator_id, created_at, updated_at) VALUES (?,?,?,?,?,'pending',?,?,?)`,
  ).bind(id, kind, refId, phone, amount, originator, now, now).run();
  try {
    const { conversationId } = await b2cRequest(env, { phone, amount, originatorId: originator, remarks });
    await env.DB.prepare('UPDATE disbursements SET conversation_id = ?, updated_at = ? WHERE id = ?').bind(conversationId, Date.now(), id).run();
    if (env.MPESA_ENV === 'mock') await applyDisbursementResult(env, { originatorId: originator, ok: true, receipt: `MOCK${id.slice(0, 8).toUpperCase()}`, desc: 'Mock payment' });
    return { ok: true as const, disbursementId: id };
  } catch (e: any) {
    await env.DB.prepare(`UPDATE disbursements SET status='failed', result_desc=?, updated_at=? WHERE id=?`).bind(String(e.message ?? e).slice(0, 200), Date.now(), id).run();
    return { ok: false as const, error: String(e.message ?? e) };
  }
}

/** Called when Daraja reports the result (or by mock mode). Idempotent. */
export async function applyDisbursementResult(env: Env, r: { originatorId: string; ok: boolean; receipt?: string | null; desc: string }) {
  const d = await env.DB.prepare('SELECT * FROM disbursements WHERE originator_id = ?').bind(r.originatorId).first<any>();
  if (!d || d.status !== 'pending') return;
  const now = Date.now();
  const upd = await env.DB.prepare(`UPDATE disbursements SET status=?, receipt=?, result_desc=?, updated_at=? WHERE id=? AND status='pending'`)
    .bind(r.ok ? 'success' : 'failed', r.receipt ?? null, r.desc.slice(0, 200), now, d.id).run();
  if (!upd.meta.changes) return;

  if (d.kind === 'refund') {
    if (!r.ok) return; // stays refund_pending so an admin can retry or settle it by hand
    const res = await env.DB.prepare(
      `UPDATE reservations SET status='refunded', refund_note=?, refunded_at=? WHERE id=? AND status='refund_pending'`,
    ).bind(`M-Pesa ${r.receipt ?? ''}`.trim(), now, d.ref_id).run();
    if (!res.meta.changes) return;
    const rv = await env.DB.prepare('SELECT user_id, reference, total FROM reservations WHERE id = ?').bind(d.ref_id).first<any>();
    await audit(env.DB, null, 'reservation.refund', 'reservation', d.ref_id, { receipt: r.receipt, amount: d.amount, auto: true }).run();
    if (rv) await notify(env.DB, rv.user_id, 'refunded', 'Refund sent', `KSh ${Number(d.amount).toLocaleString('en-KE')} for ${rv.reference} was returned to your M-Pesa.`, { reservation_id: d.ref_id });
  } else {
    const p = await env.DB.prepare('SELECT owner_id, amount FROM payouts WHERE id = ?').bind(d.ref_id).first<any>();
    if (r.ok) {
      await env.DB.prepare(`UPDATE payouts SET status='paid', paid_at=?, note=? WHERE id=?`).bind(now, `M-Pesa ${r.receipt ?? ''}`.trim(), d.ref_id).run();
      if (p) await notify(env.DB, p.owner_id, 'payout', 'Payout sent', `KSh ${Number(p.amount).toLocaleString('en-KE')} was sent to your M-Pesa.`, { payout_id: d.ref_id });
    } else {
      // Put the bookings back in the unpaid pool so the payout can be tried again.
      await env.DB.batch([
        env.DB.prepare(`UPDATE payouts SET status='failed', note=? WHERE id=?`).bind(r.desc.slice(0, 200), d.ref_id),
        env.DB.prepare(`UPDATE reservations SET payout_id = NULL WHERE payout_id = ?`).bind(d.ref_id),
      ]);
    }
  }
}

/** Refund a guest to the M-Pesa number that paid. Returns a message for the admin. */
export async function startRefund(env: Env, reservationId: string, actor: string | null) {
  const r = await env.DB.prepare('SELECT id, status, total, reference FROM reservations WHERE id = ?').bind(reservationId).first<any>();
  if (!r) return { ok: false as const, error: 'Booking not found.' };
  if (r.status !== 'refund_pending') return { ok: false as const, error: 'This booking is not waiting for a refund.' };
  const busy = await env.DB.prepare(`SELECT 1 FROM disbursements WHERE kind='refund' AND ref_id=? AND status='pending'`).bind(r.id).first();
  if (busy) return { ok: false as const, error: 'A refund is already being sent. Wait for the result.' };
  const pay = await env.DB.prepare(`SELECT phone, amount FROM payments WHERE reservation_id = ? AND status = 'success' ORDER BY updated_at DESC LIMIT 1`).bind(r.id).first<any>();
  if (!pay?.phone) return { ok: false as const, error: 'No successful M-Pesa payment found for this booking.' };
  if (!b2cConfigured(env)) return { ok: false as const, error: 'M-Pesa B2C is not set up. Refund by hand and add a note.' };
  await audit(env.DB, actor, 'reservation.refund_start', 'reservation', r.id, { amount: pay.amount }).run();
  const out = await disburse(env, 'refund', r.id, pay.phone, pay.amount, `Refund ${r.reference}`);
  return out.ok ? { ok: true as const } : { ok: false as const, error: out.error };
}

/** What an owner is owed: finished stays (checked in or out) that have not been paid out yet. */
export async function owedTo(env: Env, ownerId: string) {
  const row = await env.DB.prepare(
    `SELECT COUNT(*) AS n, COALESCE(SUM(r.total - r.commission_amount), 0) AS amount
     FROM reservations r JOIN properties p ON p.id = r.property_id
     WHERE p.owner_id = ? AND r.source = 'app' AND r.status IN ('checked_in','checked_out') AND r.payout_id IS NULL`,
  ).bind(ownerId).first<{ n: number; amount: number }>();
  return { bookings: row?.n ?? 0, amount: row?.amount ?? 0 };
}

/** Pays an owner everything they are owed. Reservations are claimed first so nothing is paid twice. */
export async function startPayout(env: Env, ownerId: string, actor: string) {
  const owner = await env.DB.prepare('SELECT id, phone, payout_phone FROM users WHERE id = ?').bind(ownerId).first<any>();
  if (!owner) return { ok: false as const, error: 'Owner not found.' };
  const phone = owner.payout_phone || owner.phone;
  if (!phone) return { ok: false as const, error: 'This owner has no M-Pesa number for payouts yet.' };
  if (!b2cConfigured(env)) return { ok: false as const, error: 'M-Pesa B2C is not set up.' };
  const open = await env.DB.prepare(`SELECT 1 FROM payouts WHERE owner_id = ? AND status = 'pending'`).bind(ownerId).first();
  if (open) return { ok: false as const, error: 'A payout to this owner is already being sent.' };

  const payoutId = newId();
  const claim = await env.DB.prepare(
    `UPDATE reservations SET payout_id = ?1 WHERE payout_id IS NULL AND source = 'app' AND status IN ('checked_in','checked_out')
       AND property_id IN (SELECT id FROM properties WHERE owner_id = ?2)`,
  ).bind(payoutId, ownerId).run();
  if (!claim.meta.changes) return { ok: false as const, error: 'Nothing to pay out yet. Money becomes payable once guests have checked in.' };
  const sum = await env.DB.prepare(`SELECT COUNT(*) AS n, COALESCE(SUM(total - commission_amount),0) AS amount FROM reservations WHERE payout_id = ?`).bind(payoutId).first<any>();
  if (!sum || sum.amount < 10) {
    await env.DB.prepare('UPDATE reservations SET payout_id = NULL WHERE payout_id = ?').bind(payoutId).run();
    return { ok: false as const, error: 'The amount is too small to send.' };
  }
  await env.DB.prepare(`INSERT INTO payouts (id, owner_id, amount, bookings, status, created_at) VALUES (?,?,?,?,'pending',?)`)
    .bind(payoutId, ownerId, sum.amount, sum.n, Date.now()).run();
  await audit(env.DB, actor, 'payout.start', 'payout', payoutId, { owner: ownerId, amount: sum.amount }).run();
  const out = await disburse(env, 'payout', payoutId, phone, sum.amount, 'KenyaStay payout');
  if (!out.ok) {
    await env.DB.batch([
      env.DB.prepare(`UPDATE payouts SET status='failed', note=? WHERE id=?`).bind(out.error.slice(0, 200), payoutId),
      env.DB.prepare('UPDATE reservations SET payout_id = NULL WHERE payout_id = ?').bind(payoutId),
    ]);
    return { ok: false as const, error: out.error };
  }
  return { ok: true as const, payoutId, amount: sum.amount as number };
}

/** Parses the Daraja B2C result body. */
export function parseB2cResult(body: any): { originatorId: string; ok: boolean; receipt: string | null; desc: string } | null {
  const r = body?.Result;
  if (!r || typeof r.OriginatorConversationID !== 'string') return null;
  const params: Array<{ Key: string; Value?: unknown }> = r.ResultParameters?.ResultParameter ?? [];
  const receipt = (params.find((p) => p.Key === 'TransactionReceipt')?.Value as string) ?? r.TransactionID ?? null;
  return { originatorId: r.OriginatorConversationID, ok: Number(r.ResultCode) === 0, receipt, desc: String(r.ResultDesc ?? '') };
}
