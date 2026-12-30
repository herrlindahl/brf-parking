/**
 * Kryptering av personuppgifter i databasen (telefonnummer och lägenhet).
 *
 * - AES-256-GCM, ny slumpad IV per värde. Lagras som "v1:<base64(iv|chiffertext)>".
 * - Lägenheten får dessutom en "blind index"-nyckel (HMAC-SHA256 av det normaliserade värdet),
 *   så att medlemmar i samma lägenhet kan matchas i SQL utan att lägenheten syns i klartext.
 * - Båda nycklarna härleds med HKDF ur hemligheten DATA_KEY (32 slumpade byte, base64).
 *
 * Värden utan prefix (från före krypteringen) läses som klartext och krypteras av encryptLegacy().
 */

const PREFIX = 'v1:';
const enc = new TextEncoder();
const dec = new TextDecoder();

type Keys = { aes: CryptoKey; hmac: CryptoKey };
let cached: { secret: string; keys: Promise<Keys> } | null = null;

const b64 = (u: Uint8Array) => btoa(String.fromCharCode(...u));
const unb64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

function keys(secret: string | undefined): Promise<Keys> {
  if (!secret) throw new Error('DATA_KEY saknas – personuppgifter kan inte krypteras');
  if (cached?.secret === secret) return cached.keys;
  const p = (async () => {
    const raw = unb64(secret);
    if (raw.length < 32) throw new Error('DATA_KEY måste vara minst 32 byte');
    const master = await crypto.subtle.importKey('raw', raw, 'HKDF', false, ['deriveKey']);
    const params = (info: string) => ({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(0), info: enc.encode(info) });
    const [aes, hmac] = await Promise.all([
      crypto.subtle.deriveKey(params('brf-parking/aes-gcm/v1'), master, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']),
      crypto.subtle.deriveKey(params('brf-parking/blind-index/v1'), master, { name: 'HMAC', hash: 'SHA-256', length: 256 }, false, ['sign']),
    ]);
    return { aes, hmac };
  })();
  cached = { secret, keys: p };
  return p;
}

type Env = { DATA_KEY?: string };

export async function encryptField(env: Env, value: string | null | undefined): Promise<string | null> {
  if (value === null || value === undefined || value === '') return null;
  const { aes } = await keys(env.DATA_KEY);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, aes, enc.encode(value)));
  const out = new Uint8Array(iv.length + ct.length);
  out.set(iv);
  out.set(ct, iv.length);
  return PREFIX + b64(out);
}

export async function decryptField(env: Env, value: string | null | undefined): Promise<string | null> {
  if (value === null || value === undefined) return null;
  if (!value.startsWith(PREFIX)) return value; // klartext från före krypteringen
  const { aes } = await keys(env.DATA_KEY);
  const data = unb64(value.slice(PREFIX.length));
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: data.slice(0, 12) }, aes, data.slice(12));
  return dec.decode(pt);
}

/** Normaliserad lägenhet (skiftläge och mellanslag spelar ingen roll). */
export const normalizeApartment = (a: string | null | undefined) => a?.trim().toLowerCase().replace(/\s+/g, '') || null;

/** Jämförelsenyckel för lägenhet, eller null om lägenhet saknas. */
export async function apartmentKey(env: Env, apartment: string | null | undefined): Promise<string | null> {
  const norm = normalizeApartment(apartment);
  if (!norm) return null;
  const { hmac } = await keys(env.DATA_KEY);
  return 'h1:' + b64(new Uint8Array(await crypto.subtle.sign('HMAC', hmac, enc.encode(norm))));
}

/** Dekrypterar angivna fält i en lista rader (på plats). */
export async function decryptRows<T extends Record<string, unknown>>(env: Env, rows: T[], fields: (keyof T)[]): Promise<T[]> {
  await Promise.all(
    rows.flatMap((r) =>
      fields.map(async (f) => {
        (r as Record<string, unknown>)[f as string] = await decryptField(env, r[f] as string | null);
      }),
    ),
  );
  return rows;
}

/** Krypterar värden som fortfarande ligger i klartext (körs en gång per instans och varje natt). */
export async function encryptLegacy(env: Env & { DB: D1Database }): Promise<number> {
  const users = (
    await env.DB.prepare(
      `SELECT id, phone, apartment FROM users
        WHERE (phone IS NOT NULL AND phone NOT LIKE 'v1:%')
           OR (apartment IS NOT NULL AND apartment NOT LIKE 'v1:%')
           OR (apartment IS NOT NULL AND apartment_key IS NULL)`,
    ).all<{ id: number; phone: string | null; apartment: string | null }>()
  ).results;
  const bookings = (
    await env.DB.prepare(`SELECT id, phone FROM bookings WHERE phone NOT LIKE 'v1:%'`).all<{ id: number; phone: string }>()
  ).results;
  const stmts: D1PreparedStatement[] = [];
  for (const u of users) {
    const phone = await decryptField(env, u.phone);
    const apartment = await decryptField(env, u.apartment);
    stmts.push(
      env.DB.prepare('UPDATE users SET phone = ?, apartment = ?, apartment_key = ? WHERE id = ?').bind(
        await encryptField(env, phone),
        await encryptField(env, apartment),
        await apartmentKey(env, apartment),
        u.id,
      ),
    );
  }
  for (const b of bookings) {
    stmts.push(env.DB.prepare('UPDATE bookings SET phone = ? WHERE id = ?').bind(await encryptField(env, b.phone), b.id));
  }
  if (stmts.length) await env.DB.batch(stmts);
  return stmts.length;
}
