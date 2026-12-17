// Safaricom Daraja (M-Pesa Express / STK Push) client, with a mock mode for local development.
import type { Env } from './lib';

const BASE = {
  sandbox: 'https://sandbox.safaricom.co.ke',
  production: 'https://api.safaricom.co.ke',
} as const;

function timestamp(): string {
  // YYYYMMDDHHmmss in UTC
  return new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
}

async function accessToken(env: Env, base: string): Promise<string> {
  const creds = btoa(`${env.MPESA_CONSUMER_KEY}:${env.MPESA_CONSUMER_SECRET}`);
  const res = await fetch(`${base}/oauth/v1/generate?grant_type=client_credentials`, {
    headers: { Authorization: `Basic ${creds}` },
  });
  if (!res.ok) throw new Error(`Daraja auth failed (${res.status})`);
  const data = (await res.json()) as { access_token: string };
  return data.access_token;
}

export type StkResult = { merchantRequestId: string; checkoutRequestId: string };

export async function stkPush(
  env: Env,
  args: { phone: string; amount: number; reference: string; description: string },
): Promise<StkResult> {
  if (env.MPESA_ENV === 'mock') {
    return {
      merchantRequestId: `mock-m-${crypto.randomUUID().slice(0, 8)}`,
      checkoutRequestId: `mock-c-${crypto.randomUUID()}`,
    };
  }
  const base = env.MPESA_ENV === 'production' ? BASE.production : BASE.sandbox;
  const token = await accessToken(env, base);
  const ts = timestamp();
  const shortcode = env.MPESA_SHORTCODE!;
  const password = btoa(`${shortcode}${env.MPESA_PASSKEY}${ts}`);
  const callback = `${env.PUBLIC_API_URL.replace(/\/+$/, '')}/mpesa/callback?token=${encodeURIComponent(env.MPESA_CALLBACK_TOKEN ?? '')}`;

  const res = await fetch(`${base}/mpesa/stkpush/v1/processrequest`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      BusinessShortCode: shortcode,
      Password: password,
      Timestamp: ts,
      TransactionType: 'CustomerPayBillOnline',
      Amount: Math.round(args.amount),
      PartyA: args.phone,
      PartyB: shortcode,
      PhoneNumber: args.phone,
      CallBackURL: callback,
      AccountReference: args.reference.slice(0, 12),
      TransactionDesc: args.description.slice(0, 13),
    }),
  });
  const data = (await res.json()) as any;
  if (!res.ok || data.ResponseCode !== '0') {
    throw new Error(data.errorMessage || data.ResponseDescription || 'STK push rejected');
  }
  return { merchantRequestId: data.MerchantRequestID, checkoutRequestId: data.CheckoutRequestID };
}

export type ParsedCallback = {
  checkoutRequestId: string;
  merchantRequestId: string;
  resultCode: number;
  resultDesc: string;
  receipt: string | null;
  amount: number | null;
};

/** Parse the Daraja STK callback body. Returns null if the shape is unexpected. */
export function parseCallback(body: any): ParsedCallback | null {
  const cb = body?.Body?.stkCallback;
  if (!cb || typeof cb.CheckoutRequestID !== 'string') return null;
  const items: Array<{ Name: string; Value?: unknown }> = cb.CallbackMetadata?.Item ?? [];
  const pick = (name: string) => items.find((i) => i.Name === name)?.Value;
  return {
    checkoutRequestId: cb.CheckoutRequestID,
    merchantRequestId: cb.MerchantRequestID,
    resultCode: Number(cb.ResultCode),
    resultDesc: String(cb.ResultDesc ?? ''),
    receipt: (pick('MpesaReceiptNumber') as string) ?? null,
    amount: pick('Amount') != null ? Number(pick('Amount')) : null,
  };
}
