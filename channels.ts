// Delivery channels for notifications: push (Firebase), SMS (Africa's Talking) and email (Resend).
// Each channel switches on only when its keys are set. Without keys it logs and does nothing.
import type { Env } from './lib';

const enc = new TextEncoder();

// ------------------------------------------------------------------ push (FCM HTTP v1)
function b64url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

let fcmCache: { token: string; exp: number } | null = null;

async function fcmAccessToken(sa: { client_email: string; private_key: string; token_uri?: string }): Promise<string> {
  if (fcmCache && fcmCache.exp > Date.now() + 60_000) return fcmCache.token;
  const now = Math.floor(Date.now() / 1000);
  const uri = sa.token_uri ?? 'https://oauth2.googleapis.com/token';
  const head = b64url(enc.encode(JSON.stringify({ alg: 'RS256', typ: 'JWT' })));
  const claim = b64url(enc.encode(JSON.stringify({
    iss: sa.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: uri, iat: now, exp: now + 3600,
  })));
  const pem = sa.private_key.replace(/-----[A-Z ]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), (c) => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(`${head}.${claim}`));
  const res = await fetch(uri, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: `grant_type=${encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer')}&assertion=${head}.${claim}.${b64url(sig)}`,
  });
  const j = (await res.json()) as any;
  if (!res.ok || !j.access_token) throw new Error('FCM auth failed');
  fcmCache = { token: j.access_token, exp: Date.now() + (Number(j.expires_in) || 3600) * 1000 };
  return j.access_token;
}

export function pushEnabled(env: Env): boolean {
  return !!env.FCM_SERVICE_ACCOUNT;
}

export async function sendPush(env: Env, userId: string, title: string, body: string, data: Record<string, unknown>) {
  if (!env.FCM_SERVICE_ACCOUNT) return;
  const { results } = await env.DB.prepare('SELECT token FROM device_tokens WHERE user_id = ?').bind(userId).all<{ token: string }>();
  if (!results.length) return;
  const sa = JSON.parse(env.FCM_SERVICE_ACCOUNT);
  const access = await fcmAccessToken(sa);
  const strData: Record<string, string> = {};
  for (const [k, v] of Object.entries(data)) strData[k] = String(v);
  for (const { token } of results) {
    const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${access}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: { token, notification: { title, body }, data: strData, android: { priority: 'HIGH', notification: { channel_id: 'kenyastay' } } },
      }),
    });
    if (!res.ok) {
      const j = (await res.json().catch(() => ({}))) as any;
      const code = j?.error?.details?.[0]?.errorCode ?? j?.error?.status;
      if (code === 'UNREGISTERED' || code === 'INVALID_ARGUMENT' || code === 'NOT_FOUND') {
        await env.DB.prepare('DELETE FROM device_tokens WHERE token = ?').bind(token).run(); // stale token
      }
    }
  }
}

// ------------------------------------------------------------------ SMS (Africa's Talking)
export function smsEnabled(env: Env): boolean {
  return !!(env.AT_USERNAME && env.AT_API_KEY);
}

export async function sendSms(env: Env, phone: string, message: string) {
  if (!smsEnabled(env)) return;
  const form = new URLSearchParams({ username: env.AT_USERNAME!, to: `+${phone.replace(/^\+/, '')}`, message: message.slice(0, 300) });
  if (env.AT_SENDER_ID) form.set('from', env.AT_SENDER_ID);
  const base = env.AT_USERNAME === 'sandbox' ? 'https://api.sandbox.africastalking.com' : 'https://api.africastalking.com';
  const res = await fetch(`${base}/version1/messaging`, {
    method: 'POST',
    headers: { apiKey: env.AT_API_KEY!, Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  if (!res.ok) console.error('sms failed', res.status);
}

// ------------------------------------------------------------------ email (Resend)
export function emailEnabled(env: Env): boolean {
  return !!(env.RESEND_API_KEY && env.EMAIL_FROM);
}

const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]!));

export async function sendEmail(env: Env, to: string, subject: string, text: string) {
  if (!emailEnabled(env)) return;
  const html = `<div style="font-family:Arial,sans-serif;max-width:520px;margin:auto;padding:24px;color:#14201b">
    <h2 style="color:#0B5D4B;margin:0 0 12px">KenyaStay</h2><h3 style="margin:0 0 8px">${esc(subject)}</h3>
    <p style="line-height:1.5">${esc(text)}</p><hr style="border:none;border-top:1px solid #e6e2d8;margin:20px 0"/>
    <p style="color:#66736e;font-size:12px">You get this because you have a KenyaStay account.</p></div>`;
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: env.EMAIL_FROM, to: [to], subject, text, html }),
  });
  if (!res.ok) console.error('email failed', res.status);
}

// ------------------------------------------------------------------ fan-out
/** Notification types that deserve an SMS or email (money and booking changes), not every chat message. */
const IMPORTANT = new Set([
  'booking_confirmed', 'new_booking', 'booking_cancelled', 'refund_pending', 'refunded',
  'payout', 'application_review', 'company_review', 'quote_new', 'quote_ready', 'quote_accepted', 'property_approved',
]);

export async function deliver(env: Env, userId: string, type: string, title: string, body: string, data: Record<string, unknown>) {
  try {
    const u = await env.DB.prepare(
      'SELECT email, phone, notify_sms, notify_email, notify_push FROM users WHERE id = ?',
    ).bind(userId).first<any>();
    if (!u) return;
    const jobs: Promise<unknown>[] = [];
    if (u.notify_push) jobs.push(sendPush(env, userId, title, body, { type, ...data }));
    if (IMPORTANT.has(type)) {
      if (u.notify_sms && u.phone) jobs.push(sendSms(env, u.phone, `KenyaStay: ${title}. ${body}`));
      if (u.notify_email && u.email && !u.email.endsWith('.invalid')) jobs.push(sendEmail(env, u.email, title, body));
    }
    await Promise.allSettled(jobs);
  } catch (e) {
    console.error('deliver failed', e);
  }
}
