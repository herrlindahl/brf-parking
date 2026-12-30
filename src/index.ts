import { Hono, type Context, type Next } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import { sendMail, fmtRange, type Mail } from './mail';
import { encryptField, decryptRows, apartmentKey, normalizeApartment, encryptLegacy } from './fields';

// ---------------------------------------------------------------------------
// Typer
// ---------------------------------------------------------------------------

type Bindings = {
  DB: D1Database;
  /** Appens fasta adress, används i alla länkar i mejl (aldrig från request-headers). */
  APP_ORIGIN?: string;
  /** Nyckel för kryptering av telefon och lägenhet (32 byte, base64). Se src/fields.ts. */
  DATA_KEY?: string;
  SETUP_TOKEN?: string;
  RESEND_API_KEY?: string;
  MAIL_FROM?: string;
  /** Hastighetsbegränsning (Workers Rate Limiting). */
  LOGIN_LIMIT?: RateLimit;
  MAIL_LIMIT?: RateLimit;
  ACTION_LIMIT?: RateLimit;
};
type Role = 'admin' | 'member';
const TEXT_SIZES = ['normal', 'large', 'xlarge'] as const;
const THEMES = ['system', 'light', 'dark', 'high_contrast'] as const;
const DENSITIES = ['comfortable', 'compact'] as const;

type User = {
  id: number;
  name: string;
  email: string;
  phone: string | null;
  apartment: string | null;
  role: Role;
  textSize: (typeof TEXT_SIZES)[number];
  theme: (typeof THEMES)[number];
  density: (typeof DENSITIES)[number];
};
type AppEnv = { Bindings: Bindings; Variables: { user: User; sessionId: string } };
type C = Context<AppEnv>;

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}
const fail = (status: number, message: string): never => {
  throw new HttpError(status, message);
};

// __Host-prefixet kräver Secure, Path=/ och ingen Domain – cookien kan inte sättas av andra subdomäner.
const SESSION_COOKIE = '__Host-session';
const SESSION_DAYS = 90;
const INVITE_HOURS = 14 * 24; // inbjudan till nytt konto
const ADMIN_RESET_HOURS = 24; // länk för nytt lösenord som admin skickar
const RESET_HOURS = 2; // "Glömt lösenordet?"
const RESET_COOLDOWN_MIN = 15;
const MAX_FAILED_LOGINS = 10;
const LOCKOUT_MIN = 15;
const MAX_UPCOMING_BOOKINGS = 5;
const LOG_DAYS = 45;
/** Avslutade bokningar och utlåningar (med telefon och regnummer) sparas så här länge. */
const BOOKING_DAYS = 90;
const LOG_PAGE_MAX = 1000;
const PBKDF2_ITER = 100_000; // max som Workers tillåter
const MAX_OFFER_HOURS = 366 * 24;

// ---------------------------------------------------------------------------
// Krypto
// ---------------------------------------------------------------------------

const enc = new TextEncoder();
const b64 = (buf: ArrayBuffer | Uint8Array) => btoa(String.fromCharCode(...new Uint8Array(buf)));
const unb64 = (s: string) => Uint8Array.from(atob(s), (ch) => ch.charCodeAt(0));

function randomToken(bytes = 32): string {
  return b64(crypto.getRandomValues(new Uint8Array(bytes)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

async function sha256(s: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', enc.encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function pbkdf2(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITER);
  return `pbkdf2$${PBKDF2_ITER}$${b64(salt)}$${b64(hash)}`;
}

async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, iter, salt, hash] = stored.split('$');
  if (algo !== 'pbkdf2' || !iter || !salt || !hash) return false;
  const expected = unb64(hash);
  const actual = await pbkdf2(password, unb64(salt), Number(iter));
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

/** Hash att jämföra mot när kontot saknas, så att svarstiden inte avslöjar vilka adresser som finns. */
let dummyHash: Promise<string> | null = null;
const getDummyHash = () => (dummyHash ??= hashPassword(randomToken()));

// ---------------------------------------------------------------------------
// Datum (svensk tid)
// ---------------------------------------------------------------------------

const nowIso = () => new Date().toISOString();

/**
 * Tider lagras som svensk lokal tid med hela timmar: "YYYY-MM-DDTHH:00".
 * Strängarna sorteras och jämförs korrekt som text. Slut-tiden är exklusiv.
 */
function nowHour(at = new Date()): string {
  // sv-SE ger "2026-12-28 22:15:03"
  const s = at.toLocaleString('sv-SE', { timeZone: 'Europe/Stockholm', hour12: false });
  return `${s.slice(0, 10)}T${s.slice(11, 13)}:00`;
}

function hoursBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}:00Z`) - Date.parse(`${a}:00Z`)) / 3_600_000);
}

type Range = { start_at: string; end_at: string };

/** Lediga delperioder av [start, end) som inte täcks av bokningarna. */
function freeIntervals(start: string, end: string, booked: Range[]): { start: string; end: string }[] {
  const result: { start: string; end: string }[] = [];
  let cursor = start;
  for (const b of [...booked].sort((x, y) => x.start_at.localeCompare(y.start_at))) {
    if (b.end_at <= cursor) continue;
    if (b.start_at >= end) break;
    if (b.start_at > cursor) result.push({ start: cursor, end: b.start_at });
    if (b.end_at > cursor) cursor = b.end_at;
    if (cursor >= end) return result;
  }
  if (cursor < end) result.push({ start: cursor, end });
  return result;
}

// ---------------------------------------------------------------------------
// Validering
// ---------------------------------------------------------------------------

type Body = Record<string, unknown>;

async function readBody(c: C): Promise<Body> {
  try {
    const b = await c.req.json();
    return b && typeof b === 'object' ? (b as Body) : {};
  } catch {
    return {};
  }
}

function optStr(v: unknown, field: string, max = 200): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') return fail(400, `${field} är ogiltigt`);
  const s = v.trim();
  if (!s) return null;
  if (s.length > max) fail(400, `${field} är för långt`);
  return s;
}

function reqStr(v: unknown, field: string, max = 200): string {
  return optStr(v, field, max) ?? fail(400, `${field} måste fyllas i`);
}

/** Datum och hel timme, "YYYY-MM-DDTHH:00". */
function vTime(v: unknown, field: string): string {
  const s = reqStr(v, field, 16);
  const ok =
    /^\d{4}-\d{2}-\d{2}T\d{2}:00$/.test(s) && new Date(`${s}:00Z`).toISOString().slice(0, 16) === s;
  return ok ? s : fail(400, `${field} måste vara ett datum och en hel timme`);
}

function vEmail(v: unknown): string {
  const s = reqStr(v, 'E-post').toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : fail(400, 'Ogiltig e-postadress');
}

function vPhone(v: unknown, required = true): string | null {
  const s = required ? reqStr(v, 'Telefonnummer', 30) : optStr(v, 'Telefonnummer', 30);
  if (s && !/^\+?[0-9 ()-]{6,20}$/.test(s)) fail(400, 'Ogiltigt telefonnummer');
  return s;
}

function vRegNumber(v: unknown): string {
  const s = reqStr(v, 'Registreringsnummer', 20).toUpperCase().replace(/[\s-]/g, '');
  return /^[A-ZÅÄÖ0-9]{2,8}$/.test(s) ? s : fail(400, 'Ogiltigt registreringsnummer');
}

function vPassword(v: unknown): string {
  if (typeof v !== 'string' || v.length < 8) fail(400, 'Lösenordet måste vara minst 8 tecken');
  if ((v as string).length > 200) fail(400, 'Lösenordet är för långt');
  return v as string;
}

function vId(v: unknown, field = 'id'): number {
  const n = Number(v);
  return Number.isInteger(n) && n > 0 ? n : fail(400, `Ogiltigt ${field}`);
}

const vFlag = (v: unknown): 0 | 1 => (v === true || v === 'on' || v === 1 || v === '1' ? 1 : 0);

function vName(v: unknown): string {
  const s = reqStr(v, 'Namn', 60).replace(/\s+/g, ' ');
  if (/[\u0000-\u001f<>]|:\/\/|www\.|@|\.(se|com|nu|net|org|io|app)\b/i.test(s)) {
    fail(400, 'Namnet får inte innehålla länkar, e-postadresser eller specialtecken');
  }
  return s;
}

function vRole(v: unknown): Role {
  return v === 'admin' ? 'admin' : 'member';
}

// ---------------------------------------------------------------------------
// DB-hjälpare
// ---------------------------------------------------------------------------

const first = <T>(c: C, sql: string, ...p: unknown[]) => c.env.DB.prepare(sql).bind(...p).first<T>();
const all = async <T>(c: C, sql: string, ...p: unknown[]) =>
  (await c.env.DB.prepare(sql).bind(...p).all<T>()).results;
const run = (c: C, sql: string, ...p: unknown[]) => c.env.DB.prepare(sql).bind(...p).run();

const isUniqueError = (e: unknown) => e instanceof Error && /UNIQUE/i.test(e.message);

// ---------------------------------------------------------------------------
// Sessioner
// ---------------------------------------------------------------------------

async function createSession(c: C, userId: number) {
  const token = randomToken();
  const expires = new Date(Date.now() + SESSION_DAYS * 86_400_000).toISOString();
  await run(c, 'DELETE FROM sessions WHERE expires_at < ?', nowIso());
  await run(c, 'INSERT INTO sessions (id, user_id, expires_at) VALUES (?, ?, ?)', await sha256(token), userId, expires);
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true, // även lokalt: webbläsare godtar Secure-cookies på http://localhost
    sameSite: 'Lax',
    path: '/',
    maxAge: SESSION_DAYS * 86_400,
  });
}

const auth = async (c: C, next: Next) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (!token) return fail(401, 'Du är inte inloggad');
  const sessionId = await sha256(token);
  const user = await first<User>(
    c,
    `SELECT u.id, u.name, u.email, u.phone, u.apartment, u.role,
            u.text_size AS textSize, u.theme, u.density
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = ? AND s.expires_at > ?`,
    sessionId,
    nowIso(),
  );
  if (!user) return fail(401, 'Du är inte inloggad');
  await decryptRows(c.env, [user], ['phone', 'apartment']);
  c.set('user', user);
  c.set('sessionId', sessionId);
  await next();
};

const adminOnly = async (c: C, next: Next) => {
  if (c.get('user').role !== 'admin') fail(403, 'Endast för administratörer');
  await next();
};

/**
 * CSRF-skydd för alla API-anrop som ändrar något:
 * - exakt `Content-Type: application/json` (kräver CORS-preflight från andra sajter), och
 * - om webbläsaren skickar Origin måste den vara appens egen.
 * Lägger också på säkerhetsheaders och förbjuder cachning av API-svar.
 */
let legacyEncrypted = false;

const apiGuard = async (c: C, next: Next) => {
  if (!legacyEncrypted) {
    await encryptLegacy(c.env);
    legacyEncrypted = true;
  }
  if (!['GET', 'HEAD', 'OPTIONS'].includes(c.req.method)) {
    const ct = (c.req.header('content-type') ?? '').split(';')[0].trim().toLowerCase();
    if (ct !== 'application/json') fail(415, 'Förväntade JSON');
    const origin = c.req.header('origin');
    if (origin) {
      let host = '';
      try {
        host = new URL(origin).host;
      } catch {
        // ogiltig Origin → host förblir tom och avvisas
      }
      if (host !== new URL(c.req.url).host) fail(403, 'Otillåten avsändare');
    }
  }
  await next();
  c.header('Cache-Control', 'no-store');
  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'no-referrer');
  c.header('X-Frame-Options', 'DENY');
};

/** Appens fasta adress för länkar i mejl. Hämtas aldrig från request-headers (kan förfalskas). */
const appOrigin = (c: C) => c.env.APP_ORIGIN || new URL(c.req.url).origin;

const clientIp = (c: C) => c.req.header('cf-connecting-ip') ?? 'okänd';

/** Hastighetsbegränsning; saknas bindningen (t.ex. i tester) släpps anropet igenom. */
async function rateLimit(limiter: RateLimit | undefined, key: string, message: string) {
  if (!limiter) return;
  const { success } = await limiter.limit({ key });
  if (!success) fail(429, message);
}

// ---------------------------------------------------------------------------
// Händelselogg (läses av admin, kan inte ändras – se migrations/0007)
// ---------------------------------------------------------------------------

type Actor = { id: number | null; name: string } | null;

/**
 * Skriver en händelse i loggen. Utförare är den inloggade användaren om inget annat anges.
 * IP-adress sparas bara när `ip` är satt (inloggningshändelser). Ett fel i loggningen
 * stoppar aldrig själva åtgärden.
 */
async function audit(c: C, action: string, details = '', opts: { actor?: Actor; ip?: boolean } = {}) {
  const user = c.get('user') as User | undefined;
  const actor = opts.actor !== undefined ? opts.actor : user ? { id: user.id, name: user.name } : null;
  try {
    await run(
      c,
      'INSERT INTO audit_log (at, actor_id, actor_name, action, details, ip) VALUES (?, ?, ?, ?, ?, ?)',
      nowIso(),
      actor?.id ?? null,
      actor?.name ?? null,
      action,
      details.slice(0, 500),
      opts.ip ? clientIp(c) : null,
    );
  } catch (e) {
    console.error('Kunde inte skriva i loggen', e);
  }
}

// Lägenhet och telefon skrivs aldrig i loggen (de lagras krypterade).
const who = (name: string | null | undefined, _apartment?: string | null) => name ?? 'okänd';

/** Ny engångslänk för att välja lösenord (inbjudan eller återställning). */
async function newInvite(c: C, userId: number, hours = INVITE_HOURS): Promise<string> {
  const token = randomToken();
  const expires = new Date(Date.now() + hours * 3_600_000).toISOString();
  await run(c, 'UPDATE users SET invite_hash = ?, invite_expires = ? WHERE id = ?', await sha256(token), expires, userId);
  // Token ligger efter # och skickas därför aldrig till servern i URL:en (syns inte i loggar).
  return `${appOrigin(c)}/#/invite/${token}`;
}

/** Skicka i bakgrunden – svaret till användaren väntar inte på mejlet. */
function mailLater(c: C, m: Mail) {
  c.executionCtx.waitUntil(sendMail(c.env, m));
}

function inviteMail(u: { name: string; email: string }, url: string, active: boolean, hours: number): Mail {
  const validity = hours >= 48 ? `${Math.round(hours / 24)} dagar` : `${hours} timmar`;
  return active
    ? {
        to: u.email,
        subject: 'Välj ett nytt lösenord – Parkering Strandudden',
        heading: `Hej ${u.name}!`,
        paragraphs: [
          'Någon (förhoppningsvis du) har bett om att få välja ett nytt lösenord till föreningens parkeringsapp.',
          `Länken gäller i ${validity} och kan bara användas en gång. Har du inte bett om det kan du strunta i mejlet – ditt nuvarande lösenord fortsätter att fungera.`,
        ],
        action: { label: 'Välj nytt lösenord', url },
      }
    : {
        to: u.email,
        subject: 'Välkommen till parkeringsappen – Brf Strandudden',
        heading: `Välkommen ${u.name}!`,
        paragraphs: [
          'Du har fått ett konto i Brf Stranduddens parkeringsapp. Där ser du din parkeringsplats eller din plats i kön, kan låna ut din plats när du är borta och boka grannars lediga platser.',
          `Välj ett lösenord via knappen nedan. Länken gäller i ${validity}.`,
          'Tips: lägg appen på hemskärmen i telefonen så hittar du den lätt.',
        ],
        action: { label: 'Välj lösenord och logga in', url },
      };
}

// ---------------------------------------------------------------------------
// App
// ---------------------------------------------------------------------------

const app = new Hono<AppEnv>();

app.use('/api/*', apiGuard);
app.use('/api/admin/*', auth, adminOnly);

app.onError(async (err, c) => {
  if (err instanceof HttpError) {
    // Inloggad användare som försöker något den inte har behörighet till
    if (err.status === 403 && c.get('user')) {
      await audit(c, 'security.denied', `${c.req.method} ${new URL(c.req.url).pathname}: ${err.message}`);
    }
    return c.json({ error: err.message }, err.status as 400);
  }
  console.error(err);
  return c.json({ error: 'Något gick fel på servern' }, 500);
});
app.notFound((c) => c.json({ error: 'Hittades inte' }, 404));

// --- Första uppstart -------------------------------------------------------

app.get('/api/setup', async (c) => {
  const r = await first<{ n: number }>(c, 'SELECT COUNT(*) AS n FROM users');
  return c.json({ needsSetup: (r?.n ?? 0) === 0 });
});

app.post('/api/setup', async (c) => {
  const b = await readBody(c);
  await rateLimit(c.env.LOGIN_LIMIT, `setup:${clientIp(c)}`, 'För många försök. Vänta en minut.');
  if (!c.env.SETUP_TOKEN || b.token !== c.env.SETUP_TOKEN) fail(403, 'Fel installationskod');
  const name = vName(b.name);
  const email = vEmail(b.email);
  const phone = vPhone(b.phone, false);
  const hash = await hashPassword(vPassword(b.password));
  const res = await run(
    c,
    `INSERT INTO users (name, email, phone, role, password_hash)
     SELECT ?, ?, ?, 'admin', ? WHERE NOT EXISTS (SELECT 1 FROM users)`,
    name,
    email,
    await encryptField(c.env, phone),
    hash,
  );
  if (!res.meta.changes) fail(409, 'Appen är redan installerad');
  await audit(c, 'auth.setup', `Appen installerad, ${name} är första admin`, {
    actor: { id: res.meta.last_row_id, name },
    ip: true,
  });
  await createSession(c, res.meta.last_row_id);
  return c.json({ ok: true });
});

// --- Inloggning ------------------------------------------------------------

app.post('/api/login', async (c) => {
  const b = await readBody(c);
  const email = vEmail(b.email);
  const password = typeof b.password === 'string' ? b.password.slice(0, 200) : '';
  await rateLimit(c.env.LOGIN_LIMIT, `login:${clientIp(c)}`, 'För många inloggningsförsök. Vänta en minut och försök igen.');
  const u = await first<{ id: number; name: string; password_hash: string | null; locked_until: string | null }>(
    c,
    'SELECT id, name, password_hash, locked_until FROM users WHERE email = ?',
    email,
  );
  if (u?.locked_until && u.locked_until > nowIso()) {
    fail(429, 'För många felaktiga försök. Vänta en kvart, eller välj nytt lösenord via "Glömt lösenordet?".');
  }
  // Räkna alltid ut en hash, så att svarstiden inte avslöjar om adressen finns.
  const ok = await verifyPassword(password, u?.password_hash ?? (await getDummyHash()));
  if (!u || !u.password_hash || !ok) {
    if (u) {
      const lockUntil = new Date(Date.now() + LOCKOUT_MIN * 60_000).toISOString();
      const r = await first<{ failed_logins: number }>(
        c,
        `UPDATE users SET failed_logins = failed_logins + 1,
                locked_until = CASE WHEN failed_logins + 1 >= ? THEN ? ELSE locked_until END
          WHERE id = ? RETURNING failed_logins`,
        MAX_FAILED_LOGINS,
        lockUntil,
        u.id,
      );
      const actor = { id: u.id, name: u.name };
      await audit(c, 'auth.login_failed', u.password_hash ? 'Fel lösenord' : 'Kontot är inte aktiverat', { actor, ip: true });
      if (r?.failed_logins === MAX_FAILED_LOGINS) {
        await audit(c, 'auth.locked', `Kontot spärrat i ${LOCKOUT_MIN} minuter efter ${MAX_FAILED_LOGINS} felaktiga försök`, {
          actor,
          ip: true,
        });
      }
    } else {
      await audit(c, 'auth.login_failed', `Okänd adress: ${email}`, { actor: null, ip: true });
    }
    fail(401, 'Fel e-post eller lösenord');
  }
  await run(c, 'UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?', u!.id);
  await audit(c, 'auth.login', '', { actor: { id: u!.id, name: u!.name }, ip: true });
  await createSession(c, u!.id);
  return c.json({ ok: true });
});

app.post('/api/logout', async (c) => {
  const token = getCookie(c, SESSION_COOKIE);
  if (token) {
    const sid = await sha256(token);
    const u = await first<{ id: number; name: string }>(
      c,
      'SELECT u.id, u.name FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id = ?',
      sid,
    );
    await run(c, 'DELETE FROM sessions WHERE id = ?', sid);
    if (u) await audit(c, 'auth.logout', '', { actor: u, ip: true });
  }
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true });
  return c.json({ ok: true });
});

app.post('/api/forgot', async (c) => {
  const b = await readBody(c);
  const email = vEmail(b.email);
  await rateLimit(c.env.MAIL_LIMIT, `forgot:${clientIp(c)}`, 'För många försök. Vänta en minut och försök igen.');
  const u = await first<{ id: number; name: string; email: string; reset_sent_at: string | null; active: number }>(
    c,
    'SELECT id, name, email, reset_sent_at, (password_hash IS NOT NULL) AS active FROM users WHERE email = ?',
    email,
  );
  const cooldown = new Date(Date.now() - RESET_COOLDOWN_MIN * 60_000).toISOString();
  if (u && (!u.reset_sent_at || u.reset_sent_at < cooldown)) {
    await run(c, 'UPDATE users SET reset_sent_at = ? WHERE id = ?', nowIso(), u.id);
    const hours = u.active ? RESET_HOURS : INVITE_HOURS;
    const url = await newInvite(c, u.id, hours);
    mailLater(c, inviteMail(u, url, !!u.active, hours));
    await audit(c, 'auth.reset_requested', `Länk för ${u.active ? 'nytt lösenord' : 'att aktivera kontot'} mejlad till ${u.email}`, {
      actor: { id: u.id, name: u.name },
      ip: true,
    });
  }
  // Samma svar oavsett om adressen finns, så att ingen kan pröva fram medlemmarnas adresser.
  return c.json({ ok: true });
});

const inviteToken = (b: Body) => (typeof b.token === 'string' && b.token.length <= 100 ? b.token : '');

app.post('/api/invite/check', async (c) => {
  const b = await readBody(c);
  await rateLimit(c.env.LOGIN_LIMIT, `invite:${clientIp(c)}`, 'För många försök. Vänta en minut.');
  const u = await first<{ name: string; email: string; active: number }>(
    c,
    'SELECT name, email, (password_hash IS NOT NULL) AS active FROM users WHERE invite_hash = ? AND invite_expires > ?',
    await sha256(inviteToken(b)),
    nowIso(),
  );
  return c.json(u ?? fail(404, 'Länken är ogiltig eller har gått ut. Be styrelsen om en ny.'));
});

app.post('/api/invite', async (c) => {
  const b = await readBody(c);
  await rateLimit(c.env.LOGIN_LIMIT, `invite:${clientIp(c)}`, 'För många försök. Vänta en minut.');
  const hash = await hashPassword(vPassword(b.password));
  const u = await first<{ id: number; name: string; active: number }>(
    c,
    'SELECT id, name, (password_hash IS NOT NULL) AS active FROM users WHERE invite_hash = ? AND invite_expires > ?',
    await sha256(inviteToken(b)),
    nowIso(),
  );
  if (!u) fail(404, 'Länken är ogiltig eller har gått ut. Be styrelsen om en ny.');
  await c.env.DB.batch([
    c.env.DB.prepare(
      `UPDATE users SET password_hash = ?, invite_hash = NULL, invite_expires = NULL,
              failed_logins = 0, locked_until = NULL
        WHERE id = ?`,
    ).bind(hash, u!.id),
    c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ?').bind(u!.id),
  ]);
  await audit(c, 'auth.password_set', u!.active ? 'Nytt lösenord valt via länk' : 'Kontot aktiverat via inbjudan', {
    actor: { id: u!.id, name: u!.name },
    ip: true,
  });
  await createSession(c, u!.id);
  return c.json({ ok: true });
});

// --- Min sida --------------------------------------------------------------

app.get('/api/me', auth, async (c) => {
  const u = c.get('user');
  const t = nowHour();
  const [spots, queue, offers, offerBookings, bookings] = await Promise.all([
    all(c, 'SELECT id, number, description, accessible, charger FROM spots WHERE user_id = ? ORDER BY number', u.id),
    first<{ pos: number; total: number }>(
      c,
      `SELECT (SELECT COUNT(*) FROM queue q2 WHERE q2.position <= q.position) AS pos,
              (SELECT COUNT(*) FROM queue) AS total
         FROM queue q WHERE q.user_id = ?`,
      u.id,
    ),
    all<{ id: number }>(
      c,
      `SELECT o.id, o.spot_id, s.number AS spot_number, o.start_at, o.end_at, o.note
         FROM offers o JOIN spots s ON s.id = o.spot_id
        WHERE s.user_id = ? AND o.end_at > ?
        ORDER BY o.start_at`,
      u.id,
      t,
    ),
    all<{ offer_id: number }>(
      c,
      `SELECT b.id, b.offer_id, b.start_at, b.end_at, b.phone, b.reg_number, bu.name
         FROM bookings b
         JOIN users bu ON bu.id = b.user_id
         JOIN offers o ON o.id = b.offer_id
         JOIN spots s ON s.id = o.spot_id
        WHERE s.user_id = ? AND b.end_at > ?
        ORDER BY b.start_at`,
      u.id,
      t,
    ),
    all(
      c,
      `SELECT b.id, b.start_at, b.end_at, b.phone, b.reg_number,
              s.number AS spot_number, s.description AS spot_description, s.accessible, s.charger,
              ou.name AS owner_name, ou.phone AS owner_phone, o.note
         FROM bookings b
         JOIN offers o ON o.id = b.offer_id
         JOIN spots s ON s.id = o.spot_id
         LEFT JOIN users ou ON ou.id = s.user_id
        WHERE b.user_id = ? AND b.end_at > ?
        ORDER BY b.start_at`,
      u.id,
      t,
    ),
  ]);
  await decryptRows(c.env, offerBookings as Record<string, unknown>[], ['phone']);
  await decryptRows(c.env, bookings as Record<string, unknown>[], ['phone', 'owner_phone']);
  return c.json({
    user: u,
    now: t,
    spots,
    queue,
    offers: offers.map((o) => ({ ...o, bookings: offerBookings.filter((b) => b.offer_id === o.id) })),
    bookings,
  });
});

app.put('/api/me', auth, async (c) => {
  const b = await readBody(c);
  const u = c.get('user');
  const name = vName(b.name);
  const phone = vPhone(b.phone, false);
  await run(c, 'UPDATE users SET name = ?, phone = ? WHERE id = ?', name, await encryptField(c.env, phone), u.id);
  const changed = [name !== u.name ? `namn ${u.name} → ${name}` : '', (phone ?? null) !== (u.phone ?? null) ? 'telefonnummer' : '']
    .filter(Boolean)
    .join(', ');
  if (changed) await audit(c, 'account.profile', `Ändrade ${changed}`);
  return c.json({ ok: true });
});

app.put('/api/me/prefs', auth, async (c) => {
  const b = await readBody(c);
  const u = c.get('user');
  const pick = <T extends string>(v: unknown, allowed: readonly T[], current: T, field: string): T => {
    if (v === undefined) return current;
    return allowed.includes(v as T) ? (v as T) : fail(400, `Ogiltigt värde för ${field}`);
  };
  const prefs = {
    textSize: pick(b.textSize, TEXT_SIZES, u.textSize, 'textstorlek'),
    theme: pick(b.theme, THEMES, u.theme, 'färgtema'),
    density: pick(b.density, DENSITIES, u.density, 'visning'),
  };
  await run(
    c,
    'UPDATE users SET text_size = ?, theme = ?, density = ? WHERE id = ?',
    prefs.textSize,
    prefs.theme,
    prefs.density,
    u.id,
  );
  return c.json({ ok: true, ...prefs });
});

app.post('/api/me/password', auth, async (c) => {
  const b = await readBody(c);
  const u = c.get('user');
  await rateLimit(c.env.LOGIN_LIMIT, `password:${u.id}`, 'För många försök. Vänta en minut.');
  const row = await first<{ password_hash: string }>(c, 'SELECT password_hash FROM users WHERE id = ?', u.id);
  const ok = row?.password_hash && typeof b.current === 'string' && (await verifyPassword(b.current, row.password_hash));
  if (!ok) fail(400, 'Nuvarande lösenord är fel');
  const hash = await hashPassword(vPassword(b.password));
  // Nytt lösenord: logga ut alla andra enheter och gör väntande länkar ogiltiga.
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE users SET password_hash = ?, invite_hash = NULL, invite_expires = NULL WHERE id = ?').bind(
      hash,
      u.id,
    ),
    c.env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND id != ?').bind(u.id, c.get('sessionId')),
  ]);
  await audit(c, 'account.password', 'Bytte lösenord (andra enheter utloggade)', { ip: true });
  return c.json({ ok: true });
});

// --- Lediga platser och bokning --------------------------------------------

app.get('/api/available', auth, async (c) => {
  const u = c.get('user');
  const t = nowHour();
  const [offers, booked] = await Promise.all([
    all<Range & { id: number; own: number }>(
      c,
      `SELECT o.id, o.spot_id, s.number AS spot_number, s.description AS spot_description, s.accessible, s.charger,
              o.start_at, o.end_at, o.note, ou.name AS owner_name, (s.user_id = ?) AS own
         FROM offers o JOIN spots s ON s.id = o.spot_id
         LEFT JOIN users ou ON ou.id = s.user_id
        WHERE o.end_at > ?
        ORDER BY o.start_at, s.number`,
      u.id,
      t,
    ),
    all<Range & { offer_id: number }>(c, 'SELECT offer_id, start_at, end_at FROM bookings WHERE end_at > ?', t),
  ]);
  const result = offers
    .map((o) => ({
      ...o,
      own: !!o.own,
      free: freeIntervals(
        o.start_at > t ? o.start_at : t,
        o.end_at,
        booked.filter((b) => b.offer_id === o.id),
      ),
    }))
    .filter((o) => o.free.length > 0);
  return c.json(result);
});

app.post('/api/offers', auth, async (c) => {
  const u = c.get('user');
  const b = await readBody(c);
  const spotId = vId(b.spot_id, 'plats');
  const start = vTime(b.start_at, 'Från');
  const end = vTime(b.end_at, 'Till');
  const note = optStr(b.note, 'Meddelande', 300);
  await rateLimit(c.env.ACTION_LIMIT, `action:${u.id}`, 'Du gör för många ändringar på kort tid. Vänta en minut.');
  if (start < nowHour()) fail(400, 'Starttiden har redan passerat');
  if (end <= start) fail(400, 'Sluttiden måste vara efter starttiden');
  if (hoursBetween(start, end) > MAX_OFFER_HOURS) fail(400, 'Perioden får vara högst ett år');

  const spot = await first<{ user_id: number | null; number: string }>(c, 'SELECT user_id, number FROM spots WHERE id = ?', spotId);
  if (!spot) fail(404, 'Platsen finns inte');
  if (spot!.user_id !== u.id && u.role !== 'admin') fail(403, 'Det här är inte din plats');

  const res = await run(
    c,
    `INSERT INTO offers (spot_id, user_id, start_at, end_at, note)
     SELECT ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM offers WHERE spot_id = ? AND start_at < ? AND end_at > ?)`,
    spotId,
    u.id,
    start,
    end,
    note,
    spotId,
    end,
    start,
  );
  if (!res.meta.changes) fail(409, 'Platsen är redan utlagd under delar av den perioden');
  await audit(
    c,
    'offer.create',
    `Plats ${spot!.number}, ${fmtRange(start, end)}${spot!.user_id !== u.id ? ' (åt innehavaren)' : ''}`,
  );
  return c.json({ ok: true, id: res.meta.last_row_id });
});

app.delete('/api/offers/:id', auth, async (c) => {
  const u = c.get('user');
  const id = vId(c.req.param('id'));
  const offer = await first<Range & { owner_id: number | null; creator_id: number; spot_number: string }>(
    c,
    `SELECT s.user_id AS owner_id, o.user_id AS creator_id, s.number AS spot_number, o.start_at, o.end_at
       FROM offers o JOIN spots s ON s.id = o.spot_id WHERE o.id = ?`,
    id,
  );
  if (!offer) fail(404, 'Hittades inte');
  if (u.role !== 'admin' && offer!.owner_id !== u.id && offer!.creator_id !== u.id) fail(403, 'Inte tillåtet');
  // I ett enda anrop, så att en bokning som görs samtidigt inte kan raderas utan besked.
  const res = await run(
    c,
    'DELETE FROM offers WHERE id = ? AND NOT EXISTS (SELECT 1 FROM bookings WHERE offer_id = ? AND end_at > ?)',
    id,
    id,
    nowHour(),
  );
  if (!res.meta.changes) fail(409, 'Det finns bokningar på perioden. Avboka dem först (kontakta gärna bokaren).');
  await audit(c, 'offer.delete', `Plats ${offer!.spot_number}, ${fmtRange(offer!.start_at, offer!.end_at)}`);
  return c.json({ ok: true });
});

app.post('/api/bookings', auth, async (c) => {
  const u = c.get('user');
  const b = await readBody(c);
  const offerId = vId(b.offer_id, 'erbjudande');
  const start = vTime(b.start_at, 'Från');
  const end = vTime(b.end_at, 'Till');
  const phone = vPhone(b.phone)!;
  const reg = vRegNumber(b.reg_number);
  await rateLimit(c.env.ACTION_LIMIT, `action:${u.id}`, 'Du gör för många ändringar på kort tid. Vänta en minut.');
  const mine = await first<{ n: number }>(
    c,
    'SELECT COUNT(*) AS n FROM bookings WHERE user_id = ? AND end_at > ?',
    u.id,
    nowHour(),
  );
  if (mine!.n >= MAX_UPCOMING_BOOKINGS) {
    fail(409, `Du kan ha högst ${MAX_UPCOMING_BOOKINGS} kommande bokningar samtidigt, så att fler grannar får chansen.`);
  }

  const offer = await first<Range & { owner_id: number | null }>(
    c,
    `SELECT o.start_at, o.end_at, s.user_id AS owner_id
       FROM offers o JOIN spots s ON s.id = o.spot_id WHERE o.id = ?`,
    offerId,
  );
  if (!offer) fail(404, 'Erbjudandet finns inte längre');
  if (offer!.owner_id === u.id) fail(400, 'Du kan inte boka din egen plats');
  if (start < nowHour()) fail(400, 'Starttiden har redan passerat');
  if (end <= start) fail(400, 'Sluttiden måste vara efter starttiden');
  if (start < offer!.start_at || end > offer!.end_at) fail(400, 'Tiden ligger utanför det som lånas ut');

  const res = await run(
    c,
    `INSERT INTO bookings (offer_id, user_id, start_at, end_at, phone, reg_number)
     SELECT ?, ?, ?, ?, ?, ?
      WHERE NOT EXISTS (SELECT 1 FROM bookings WHERE offer_id = ? AND start_at < ? AND end_at > ?)`,
    offerId,
    u.id,
    start,
    end,
    await encryptField(c.env, phone),
    reg,
    offerId,
    end,
    start,
  );
  if (!res.meta.changes) fail(409, 'Någon hann boka delar av den tiden. Välj en annan tid.');
  if (!u.phone) await run(c, 'UPDATE users SET phone = ? WHERE id = ?', await encryptField(c.env, phone), u.id);

  const owner = await first<{ name: string; email: string; spot_number: string }>(
    c,
    `SELECT ou.name, ou.email, s.number AS spot_number
       FROM offers o JOIN spots s ON s.id = o.spot_id JOIN users ou ON ou.id = s.user_id
      WHERE o.id = ?`,
    offerId,
  );
  const spotNo = owner?.spot_number ?? (await first<{ n: string }>(c, 'SELECT s.number AS n FROM offers o JOIN spots s ON s.id = o.spot_id WHERE o.id = ?', offerId))?.n;
  await audit(c, 'booking.create', `Plats ${spotNo}, ${fmtRange(start, end)}, regnr ${reg}${owner ? `, innehavare ${owner.name}` : ''}`);
  if (owner) {
    mailLater(c, {
      to: owner.email,
      replyTo: u.email,
      subject: `Plats ${owner.spot_number} är bokad ${fmtRange(start, end)}`,
      heading: `${u.name} har bokat din plats`,
      paragraphs: [`Hej ${owner.name}! Din parkeringsplats har bokats under en period du lagt ut.`],
      facts: [
        ['Plats', owner.spot_number],
        ['Period', fmtRange(start, end)],
        ['Bokad av', u.name + (u.apartment ? ` (lgh ${u.apartment})` : '')],
        ['Telefon', phone],
        ['Regnummer', reg],
      ],
      action: { label: 'Se bokningen i appen', url: `${appOrigin(c)}/#/` },
      footer: `Svara på mejlet för att nå ${u.name}. Du får det här mejlet eftersom du har lånat ut din plats i föreningens parkeringsapp.`,
    });
  }
  return c.json({ ok: true, id: res.meta.last_row_id });
});

app.delete('/api/bookings/:id', auth, async (c) => {
  const u = c.get('user');
  const id = vId(c.req.param('id'));
  await rateLimit(c.env.ACTION_LIMIT, `action:${u.id}`, 'Du gör för många ändringar på kort tid. Vänta en minut.');
  type Row = Range & {
    user_id: number;
    owner_id: number | null;
    spot_number: string;
    reg_number: string;
    booker_name: string;
    booker_email: string;
    owner_name: string | null;
    owner_email: string | null;
  };
  const bk = await first<Row>(
    c,
    `SELECT b.user_id, b.start_at, b.end_at, b.reg_number, s.user_id AS owner_id, s.number AS spot_number,
            bu.name AS booker_name, bu.email AS booker_email, ou.name AS owner_name, ou.email AS owner_email
       FROM bookings b
       JOIN offers o ON o.id = b.offer_id
       JOIN spots s ON s.id = o.spot_id
       JOIN users bu ON bu.id = b.user_id
       LEFT JOIN users ou ON ou.id = s.user_id
      WHERE b.id = ?`,
    id,
  );
  if (!bk) fail(404, 'Bokningen finns inte');
  if (u.role !== 'admin' && bk!.user_id !== u.id && bk!.owner_id !== u.id) fail(403, 'Inte tillåtet');
  await run(c, 'DELETE FROM bookings WHERE id = ?', id);
  await audit(
    c,
    'booking.cancel',
    `Plats ${bk!.spot_number}, ${fmtRange(bk!.start_at, bk!.end_at)}, regnr ${bk!.reg_number}${bk!.user_id !== u.id ? `, bokad av ${bk!.booker_name}` : ''}`,
  );

  // Bara kommande/pågående bokningar är intressanta att meddela om.
  if (bk!.end_at > nowHour()) {
    const period = fmtRange(bk!.start_at, bk!.end_at);
    const facts: [string, string][] = [
      ['Plats', bk!.spot_number],
      ['Period', period],
      ['Regnummer', bk!.reg_number],
      ['Avbokad av', u.name],
    ];
    if (bk!.user_id !== u.id) {
      mailLater(c, {
        to: bk!.booker_email,
        replyTo: u.email,
        subject: `Din bokning av plats ${bk!.spot_number} är avbokad`,
        heading: 'Din bokning är avbokad',
        paragraphs: [
          `Hej ${bk!.booker_name}! Din bokning av plats ${bk!.spot_number} ${period} har avbokats, så platsen kan inte användas då.`,
          'Titta gärna efter en annan ledig plats i appen.',
        ],
        facts,
        action: { label: 'Se lediga platser', url: `${appOrigin(c)}/#/lediga` },
      });
    }
    if (bk!.owner_email && bk!.owner_id !== u.id) {
      mailLater(c, {
        to: bk!.owner_email,
        replyTo: u.email,
        subject: `Bokningen av plats ${bk!.spot_number} ${period} är avbokad`,
        heading: 'En bokning av din plats är avbokad',
        paragraphs: [`Hej ${bk!.owner_name}! ${bk!.booker_name}s bokning av din plats är avbokad. Perioden är ledig att boka igen.`],
        facts,
        action: { label: 'Öppna appen', url: `${appOrigin(c)}/#/` },
      });
    }
  }
  return c.json({ ok: true });
});

// --- Admin: medlemmar ------------------------------------------------------

app.get('/api/admin/users', async (c) => {
  const users = await all(
    c,
    `SELECT u.id, u.name, u.email, u.phone, u.apartment, u.role,
            (u.password_hash IS NOT NULL) AS active,
            (SELECT group_concat(number, ', ') FROM spots WHERE user_id = u.id) AS spots,
            CASE WHEN q.user_id IS NULL THEN NULL
                 ELSE (SELECT COUNT(*) FROM queue q2 WHERE q2.position <= q.position) END AS queue_pos
       FROM users u LEFT JOIN queue q ON q.user_id = u.id
      ORDER BY u.name COLLATE NOCASE`,
  );
  return c.json(await decryptRows(c.env, users as Record<string, unknown>[], ['phone', 'apartment']));
});

app.post('/api/admin/users', async (c) => {
  const b = await readBody(c);
  const name = vName(b.name);
  const email = vEmail(b.email);
  const phone = vPhone(b.phone, false);
  const apartment = optStr(b.apartment, 'Lägenhet', 50);
  const role = vRole(b.role);
  const queued = b.queue === true || b.queue === 'on';
  if (queued) await assertMayQueue(c, null, apartment);
  let id: number;
  try {
    const res = await run(
      c,
      'INSERT INTO users (name, email, phone, apartment, apartment_key, role) VALUES (?, ?, ?, ?, ?, ?)',
      name,
      email,
      await encryptField(c.env, phone),
      await encryptField(c.env, apartment),
      await apartmentKey(c.env, apartment),
      role,
    );
    id = res.meta.last_row_id;
  } catch (e) {
    if (isUniqueError(e)) fail(409, 'Det finns redan en medlem med den e-postadressen');
    throw e;
  }
  if (queued) await addToQueue(c, id!);
  const inviteUrl = await newInvite(c, id!);
  const hours = INVITE_HOURS;
  const emailed =
    b.send_invite === true || b.send_invite === 'on'
      ? await sendMail(c.env, inviteMail({ name, email }, inviteUrl, false, INVITE_HOURS))
      : false;
  await audit(
    c,
    'member.create',
    `${who(name, apartment)}, ${email}${role === 'admin' ? ', admin' : ''}${queued ? ', ställd i kön' : ''}; inbjudan ${emailed ? 'mejlad' : 'som länk'}`,
  );
  return c.json({ ok: true, id: id!, inviteUrl, emailed, email, hours });
});

app.put('/api/admin/users/:id', async (c) => {
  const id = vId(c.req.param('id'));
  const b = await readBody(c);
  const role = vRole(b.role);
  if (id === c.get('user').id && role !== 'admin') fail(400, 'Du kan inte ta bort din egen admin-behörighet');
  const next = {
    name: vName(b.name),
    email: vEmail(b.email),
    phone: vPhone(b.phone, false) ?? null,
    apartment: optStr(b.apartment, 'Lägenhet', 50) ?? null,
    role,
  };
  const before = await first<typeof next & { in_queue: number }>(
    c,
    'SELECT name, email, phone, apartment, role, EXISTS (SELECT 1 FROM queue WHERE user_id = users.id) AS in_queue FROM users WHERE id = ?',
    id,
  );
  if (!before) fail(404, 'Medlemmen finns inte');
  await decryptRows(c.env, [before!], ['phone', 'apartment']);
  if (before!.in_queue && aptKey(before!.apartment) !== aptKey(next.apartment) && aptKey(next.apartment)) {
    const h = await household(c, null, next.apartment);
    if (h.spots) {
      fail(409, `Lägenhet ${next.apartment} har redan plats ${h.spots}. Ta först bort ${before!.name} ur kön.`);
    }
  }
  try {
    await run(
      c,
      'UPDATE users SET name = ?, email = ?, phone = ?, apartment = ?, apartment_key = ?, role = ? WHERE id = ?',
      next.name,
      next.email,
      await encryptField(c.env, next.phone),
      await encryptField(c.env, next.apartment),
      await apartmentKey(c.env, next.apartment),
      next.role,
      id,
    );
  } catch (e) {
    if (isUniqueError(e)) fail(409, 'Det finns redan en medlem med den e-postadressen');
    throw e;
  }
  const labels = { name: 'namn', email: 'e-post', phone: 'telefon', apartment: 'lägenhet', role: 'roll' } as const;
  const changes = (Object.keys(labels) as (keyof typeof labels)[])
    .filter((k) => (before![k] ?? null) !== next[k])
    .map((k) => (k === 'phone' || k === 'apartment' ? labels[k] : `${labels[k]} ${before![k] ?? '–'} → ${next[k] ?? '–'}`));
  if (changes.length) await audit(c, 'member.update', `${before!.name}: ${changes.join(', ')}`);
  return c.json({ ok: true });
});

app.delete('/api/admin/users/:id', async (c) => {
  const id = vId(c.req.param('id'));
  if (id === c.get('user').id) fail(400, 'Du kan inte ta bort dig själv');
  const gone = await first<{ name: string; email: string; apartment: string | null }>(
    c,
    'SELECT name, email, apartment FROM users WHERE id = ?',
    id,
  );
  await run(c, 'DELETE FROM users WHERE id = ?', id);
  if (gone) await audit(c, 'member.delete', `${who(gone.name, gone.apartment)}, ${gone.email}`);
  return c.json({ ok: true });
});

app.post('/api/admin/users/:id/invite', async (c) => {
  const id = vId(c.req.param('id'));
  const b = await readBody(c);
  const u = await first<{ name: string; email: string; active: number }>(
    c,
    'SELECT name, email, (password_hash IS NOT NULL) AS active FROM users WHERE id = ?',
    id,
  );
  if (!u) fail(404, 'Medlemmen finns inte');
  // Aktiva konton får en kortlivad länk för nytt lösenord; nya konton en längre inbjudan.
  const hours = u!.active ? ADMIN_RESET_HOURS : INVITE_HOURS;
  const inviteUrl = await newInvite(c, id, hours);
  const emailed = b.send === true ? await sendMail(c.env, inviteMail(u!, inviteUrl, !!u!.active, hours)) : false;
  await audit(
    c,
    'member.invite',
    `${u!.active ? 'Länk för nytt lösenord' : 'Ny inbjudan'} till ${u!.name}, ${emailed ? `mejlad till ${u!.email}` : 'visad som länk'}`,
  );
  return c.json({ ok: true, inviteUrl, emailed, email: u!.email, hours });
});

// --- Admin: platser --------------------------------------------------------

/**
 * När en plats får en ny innehavare (eller blir ledig) ska ingen annans utlåning ligga kvar:
 * kommande utlåningar som inte lagts ut av den nya innehavaren tas bort, och den som
 * hade bokat dem får besked.
 */
async function dropStaleOffers(c: C, spotId: number, ownerId: number | null) {
  const now = nowHour();
  const affected = await all<Range & { name: string; email: string; spot_number: string }>(
    c,
    `SELECT b.start_at, b.end_at, bu.name, bu.email, s.number AS spot_number
       FROM bookings b
       JOIN offers o ON o.id = b.offer_id
       JOIN spots s ON s.id = o.spot_id
       JOIN users bu ON bu.id = b.user_id
      WHERE o.spot_id = ? AND o.user_id IS NOT ? AND b.end_at > ?`,
    spotId,
    ownerId,
    now,
  );
  const res = await run(c, 'DELETE FROM offers WHERE spot_id = ? AND user_id IS NOT ? AND end_at > ?', spotId, ownerId, now);
  if (res.meta.changes) {
    await audit(
      c,
      'booking.auto_cancel',
      `Plats ${affected[0]?.spot_number ?? spotId} bytte innehavare: ${res.meta.changes} utlåning(ar) borttagna` +
        (affected.length ? `, avbokade och meddelade: ${affected.map((a) => a.name).join(', ')}` : ''),
    );
  }
  for (const a of affected) {
    mailLater(c, {
      to: a.email,
      subject: `Din bokning av plats ${a.spot_number} är avbokad`,
      heading: 'Din bokning är avbokad',
      paragraphs: [
        `Hej ${a.name}! Plats ${a.spot_number} har fått en ny innehavare, så din bokning ${fmtRange(a.start_at, a.end_at)} gäller inte längre.`,
        'Titta gärna efter en annan ledig plats i appen.',
      ],
      action: { label: 'Se lediga platser', url: `${appOrigin(c)}/#/lediga` },
    });
  }
}

app.get('/api/admin/spots', async (c) => {
  const spots = await all<{ number: string }>(
    c,
    `SELECT s.id, s.number, s.description, s.accessible, s.charger, s.user_id, u.name AS user_name, u.apartment AS user_apartment
       FROM spots s LEFT JOIN users u ON u.id = s.user_id`,
  );
  await decryptRows(c.env, spots, ['user_apartment' as never]);
  spots.sort((a, b) => a.number.localeCompare(b.number, 'sv', { numeric: true }));
  return c.json(spots);
});

app.post('/api/admin/spots', async (c) => {
  const b = await readBody(c);
  const input = reqStr(b.numbers, 'Platsnummer', 2000);
  const description = optStr(b.description, 'Beskrivning', 200);
  const accessible = vFlag(b.accessible);
  const charger = vFlag(b.charger);
  const numbers: string[] = [];
  for (const part of input.split(/[,;\n]+/).map((s) => s.trim()).filter(Boolean)) {
    const m = part.match(/^(\D*?)(\d+)\s*-\s*\1?(\d+)$/);
    if (m) {
      const [, prefix, from, to] = m;
      const a = Number(from);
      const z = Number(to);
      if (z < a || z - a > 500) fail(400, `Ogiltigt intervall: ${part}`);
      for (let i = a; i <= z; i++) numbers.push(`${prefix}${i}`);
    } else {
      if (part.length > 20) fail(400, `För långt platsnummer: ${part}`);
      numbers.push(part);
    }
  }
  if (!numbers.length) fail(400, 'Ange minst ett platsnummer');
  const stmt = c.env.DB.prepare(
    'INSERT OR IGNORE INTO spots (number, description, accessible, charger) VALUES (?, ?, ?, ?)',
  );
  const results = await c.env.DB.batch(numbers.map((n) => stmt.bind(n, description, accessible, charger)));
  const created = results.reduce((sum, r) => sum + (r.meta.changes ?? 0), 0);
  if (created) {
    const extra = [accessible ? 'handikappplats' : '', charger ? 'laddplats' : ''].filter(Boolean).join(', ');
    await audit(c, 'spot.create', `${created} plats(er) skapade: ${input}${extra ? ` (${extra})` : ''}`);
  }
  return c.json({ ok: true, created, skipped: numbers.length - created });
});

app.put('/api/admin/spots/:id', async (c) => {
  const id = vId(c.req.param('id'));
  const b = await readBody(c);
  const number = reqStr(b.number, 'Platsnummer', 20);
  const description = optStr(b.description, 'Beskrivning', 200);
  const userId = b.user_id === null || b.user_id === '' || b.user_id === undefined ? null : vId(b.user_id, 'medlem');
  const before = await first<{
    user_id: number | null;
    number: string;
    description: string | null;
    accessible: number;
    charger: number;
    holder: string | null;
    holder_apartment: string | null;
  }>(
    c,
    `SELECT s.user_id, s.number, s.description, s.accessible, s.charger, u.name AS holder, u.apartment AS holder_apartment
       FROM spots s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ?`,
    id,
  );
  if (!before) fail(404, 'Platsen finns inte');
  await decryptRows(c.env, [before!], ['holder_apartment']);
  const stmts = [
    c.env.DB.prepare(
      'UPDATE spots SET number = ?, description = ?, accessible = ?, charger = ?, user_id = ? WHERE id = ?',
    ).bind(number, description, vFlag(b.accessible), vFlag(b.charger), userId, id),
  ];
  // En plats per lägenhet. En extra plats får bara tilldelas när ingen står i kön.
  let extra = '';
  if (userId && userId !== before!.user_id) {
    const holder = await first<{ name: string; apartment: string | null }>(c, 'SELECT name, apartment FROM users WHERE id = ?', userId);
    if (!holder) fail(404, 'Medlemmen finns inte');
    await decryptRows(c.env, [holder!], ['apartment']);
    const h = await household(c, userId, holder!.apartment, id);
    // Flyttas platsen inom samma lägenhet ökar inte lägenhetens antal platser.
    const sameHousehold = !!aptKey(before!.holder_apartment) && aptKey(before!.holder_apartment) === aptKey(holder!.apartment);
    if (h.spots && !sameHousehold) {
      const q = await first<{ n: number }>(c, 'SELECT COUNT(*) AS n FROM queue');
      if (q!.n > 0) {
        fail(
          409,
          `${householdLabel(holder!.apartment)} har redan plats ${h.spots}. Det är en plats per lägenhet – ` +
            `en extra plats kan bara tilldelas när kön är tom (nu står ${q!.n} i kön).`,
        );
      }
      extra = ` (extra plats – lägenheten har redan ${h.spots}, kön var tom)`;
    }
    stmts.push(await leaveQueueStmt(c, userId, holder!.apartment));
  }
  try {
    const [res] = await c.env.DB.batch(stmts);
    if (!res.meta.changes) fail(404, 'Platsen finns inte');
  } catch (e) {
    if (isUniqueError(e)) fail(409, 'Det platsnumret finns redan');
    throw e;
  }
  const changes: string[] = [];
  if (before!.number !== number) changes.push(`nummer ${before!.number} → ${number}`);
  if ((before!.description ?? null) !== (description ?? null)) changes.push('beskrivning');
  if (!!before!.accessible !== !!vFlag(b.accessible)) changes.push(vFlag(b.accessible) ? 'blev handikappplats' : 'inte längre handikappplats');
  if (!!before!.charger !== !!vFlag(b.charger)) changes.push(vFlag(b.charger) ? 'fick laddning' : 'utan laddning');
  if (before!.user_id !== userId) {
    const holder = userId ? (await first<{ name: string }>(c, 'SELECT name FROM users WHERE id = ?', userId))?.name : null;
    changes.push(`innehavare ${before!.holder ?? 'ingen'} → ${holder ?? 'ingen (ledig)'}${extra}`);
  }
  if (changes.length) await audit(c, 'spot.update', `Plats ${before!.number}: ${changes.join(', ')}`);
  if (before!.user_id !== userId) await dropStaleOffers(c, id, userId);
  return c.json({ ok: true });
});

app.delete('/api/admin/spots/:id', async (c) => {
  const id = vId(c.req.param('id'));
  const spot = await first<{ number: string; holder: string | null }>(
    c,
    'SELECT s.number, u.name AS holder FROM spots s LEFT JOIN users u ON u.id = s.user_id WHERE s.id = ?',
    id,
  );
  await run(c, 'DELETE FROM spots WHERE id = ?', id);
  if (spot) await audit(c, 'spot.delete', `Plats ${spot.number}${spot.holder ? ` (innehavare ${spot.holder})` : ''}`);
  return c.json({ ok: true });
});

// --- Admin: kö -------------------------------------------------------------

// Regel: en parkeringsplats per lägenhet. Medlemmar med samma lägenhet (utan hänsyn till
// skiftläge och mellanslag) räknas som ett hushåll. Saknas lägenhet gäller regeln per person.
const aptKey = normalizeApartment;

/** Platser som hushållet har och vem i hushållet som står i kön. */
async function household(c: C, userId: number | null, apartment: string | null, excludeSpotId = 0) {
  const apt = await apartmentKey(c.env, apartment);
  const r = await first<{ spots: string | null; queued: string | null }>(
    c,
    `SELECT
       (SELECT group_concat(s.number, ', ') FROM spots s JOIN users h ON h.id = s.user_id
         WHERE s.id != ? AND (h.id = ? OR h.apartment_key = ?)) AS spots,
       (SELECT h.name FROM queue q JOIN users h ON h.id = q.user_id
         WHERE h.id = ? OR h.apartment_key = ?) AS queued`,
    excludeSpotId,
    userId,
    apt,
    userId,
    apt,
  );
  return { spots: r?.spots ?? null, queued: r?.queued ?? null };
}

const householdLabel = (apartment: string | null) => (apartment ? `Lägenhet ${apartment}` : 'Medlemmen');

/** Stoppar köplats om hushållet redan har en plats eller redan står i kön. */
async function assertMayQueue(c: C, userId: number | null, apartment: string | null) {
  const h = await household(c, userId, apartment);
  if (h.spots) {
    fail(
      409,
      `${householdLabel(apartment)} har redan plats ${h.spots}. Det är en plats per lägenhet, så ingen mer i lägenheten kan ställas i kön. ` +
        'Är kön tom kan en extra plats tilldelas direkt under Platser.',
    );
  }
  if (h.queued) fail(409, `${h.queued} ${apartment ? `i lägenhet ${apartment} ` : ''}står redan i kön. Det är en köplats per lägenhet.`);
}

/** Den som får en plats lämnar kön – liksom alla andra i samma lägenhet. */
const leaveQueueStmt = async (c: C, userId: number, apartment: string | null) =>
  c.env.DB.prepare('DELETE FROM queue WHERE user_id IN (SELECT id FROM users WHERE id = ? OR apartment_key = ?)').bind(
    userId,
    await apartmentKey(c.env, apartment),
  );

async function addToQueue(c: C, userId: number) {
  try {
    await run(
      c,
      'INSERT INTO queue (user_id, position) SELECT ?, COALESCE(MAX(position), 0) + 1 FROM queue',
      userId,
    );
  } catch (e) {
    if (isUniqueError(e) || /PRIMARY KEY/i.test(String(e))) fail(409, 'Medlemmen står redan i kön');
    throw e;
  }
}

app.get('/api/admin/queue', async (c) => {
  const q = await all(
    c,
    `SELECT q.user_id, q.position, q.added_at, u.name, u.apartment, u.phone, u.email
       FROM queue q JOIN users u ON u.id = q.user_id
      ORDER BY q.position`,
  );
  return c.json(await decryptRows(c.env, q as Record<string, unknown>[], ['phone', 'apartment']));
});

app.post('/api/admin/queue', async (c) => {
  const b = await readBody(c);
  const userId = vId(b.user_id, 'medlem');
  const u = await first<{ name: string; apartment: string | null }>(c, 'SELECT name, apartment FROM users WHERE id = ?', userId);
  if (!u) fail(404, 'Medlemmen finns inte');
  await decryptRows(c.env, [u!], ['apartment']);
  await assertMayQueue(c, userId, u!.apartment);
  await addToQueue(c, userId);
  await audit(c, 'queue.add', `${who(u!.name, u!.apartment)} ställd sist i kön`);
  return c.json({ ok: true });
});

app.post('/api/admin/queue/:userId/move', async (c) => {
  const userId = vId(c.req.param('userId'));
  const b = await readBody(c);
  const up = b.dir === 'up';
  const me = await first<{ position: number }>(c, 'SELECT position FROM queue WHERE user_id = ?', userId);
  if (!me) fail(404, 'Medlemmen står inte i kön');
  const other = await first<{ user_id: number; position: number }>(
    c,
    up
      ? 'SELECT user_id, position FROM queue WHERE position < ? ORDER BY position DESC LIMIT 1'
      : 'SELECT user_id, position FROM queue WHERE position > ? ORDER BY position ASC LIMIT 1',
    me!.position,
  );
  if (!other) return c.json({ ok: true });
  await c.env.DB.batch([
    c.env.DB.prepare('UPDATE queue SET position = ? WHERE user_id = ?').bind(other.position, userId),
    c.env.DB.prepare('UPDATE queue SET position = ? WHERE user_id = ?').bind(me!.position, other.user_id),
  ]);
  const names = await all<{ id: number; name: string }>(c, 'SELECT id, name FROM users WHERE id IN (?, ?)', userId, other.user_id);
  const nameOf = (i: number) => names.find((n) => n.id === i)?.name ?? 'okänd';
  await audit(c, 'queue.move', `${nameOf(userId)} flyttad ${up ? 'upp' : 'ner'} förbi ${nameOf(other.user_id)}`);
  return c.json({ ok: true });
});

app.delete('/api/admin/queue/:userId', async (c) => {
  const userId = vId(c.req.param('userId'));
  const u = await first<{ name: string; apartment: string | null }>(c, 'SELECT name, apartment FROM users WHERE id = ?', userId);
  const res = await run(c, 'DELETE FROM queue WHERE user_id = ?', userId);
  if (res.meta.changes) await audit(c, 'queue.remove', `${who(u?.name, u?.apartment)} borttagen ur kön`);
  return c.json({ ok: true });
});

app.post('/api/admin/queue/:userId/assign', async (c) => {
  const userId = vId(c.req.param('userId'));
  const b = await readBody(c);
  const spotId = vId(b.spot_id, 'plats');
  const holder = await first<{ apartment: string | null }>(c, 'SELECT apartment FROM users WHERE id = ?', userId);
  if (!holder) fail(404, 'Medlemmen finns inte');
  await decryptRows(c.env, [holder!], ['apartment']);
  const h = await household(c, userId, holder!.apartment);
  if (h.spots) fail(409, `${householdLabel(holder!.apartment)} har redan plats ${h.spots}. Ta bort medlemmen ur kön i stället.`);
  const res = await run(c, 'UPDATE spots SET user_id = ? WHERE id = ? AND user_id IS NULL', userId, spotId);
  if (!res.meta.changes) fail(409, 'Platsen är inte ledig');
  await (await leaveQueueStmt(c, userId, holder!.apartment)).run();
  const info = await first<{ name: string; apartment: string | null; number: string }>(
    c,
    'SELECT u.name, u.apartment, s.number FROM users u, spots s WHERE u.id = ? AND s.id = ?',
    userId,
    spotId,
  );
  await audit(c, 'queue.assign', `${who(info?.name, info?.apartment)} fick plats ${info?.number ?? spotId} från kön`);
  await dropStaleOffers(c, spotId, userId);
  return c.json({ ok: true });
});

// --- Admin: logg (bara läsning – det finns inget API för att ändra eller ta bort) ---

const LOG_CATEGORIES = ['auth', 'account', 'offer', 'booking', 'member', 'spot', 'queue', 'security', 'system'] as const;

app.get('/api/admin/log', async (c) => {
  const cat = c.req.query('kat') ?? '';
  const q = (c.req.query('q') ?? '').trim().slice(0, 100);
  const limit = Math.min(Math.max(Number(c.req.query('limit')) || 100, 1), LOG_PAGE_MAX);
  const where: string[] = [];
  const args: unknown[] = [];
  if (cat) {
    if (!(LOG_CATEGORIES as readonly string[]).includes(cat)) fail(400, 'Okänd kategori');
    where.push('action LIKE ?');
    args.push(`${cat}.%`);
  }
  if (q) {
    // LIKE med escape, så att % och _ i söktexten tolkas bokstavligt
    const like = `%${q.replace(/[\\%_]/g, (m) => `\\${m}`)}%`;
    where.push("(actor_name LIKE ? ESCAPE '\\' OR details LIKE ? ESCAPE '\\' OR ip LIKE ? ESCAPE '\\')");
    args.push(like, like, like);
  }
  const rows = await all(
    c,
    `SELECT id, at, actor_id, actor_name, action, details, ip FROM audit_log
      ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
      ORDER BY at DESC, id DESC LIMIT ?`,
    ...args,
    limit + 1,
  );
  return c.json({ entries: rows.slice(0, limit), more: rows.length > limit, days: LOG_DAYS });
});

export default {
  fetch: app.fetch,
  /**
   * Varje natt (dataminimering enligt GDPR):
   * - bokningar och utlåningar som tog slut för mer än 90 dagar sedan,
   * - loggposter äldre än 45 dagar,
   * - utgångna sessioner och engångslänkar.
   */
  async scheduled(_event, env) {
    await encryptLegacy(env);
    const bookingCutoff = nowHour(new Date(Date.now() - BOOKING_DAYS * 86_400_000));
    const [bookings, offers] = await env.DB.batch([
      env.DB.prepare('DELETE FROM bookings WHERE end_at < ?').bind(bookingCutoff),
      // Utlåningar tar med sig sina bokningar (ON DELETE CASCADE)
      env.DB.prepare('DELETE FROM offers WHERE end_at < ?').bind(bookingCutoff),
      env.DB.prepare('UPDATE users SET invite_hash = NULL, invite_expires = NULL WHERE invite_expires < ?').bind(
        new Date().toISOString(),
      ),
    ]);
    if (bookings.meta.changes || offers.meta.changes) {
      await env.DB.prepare(
        "INSERT INTO audit_log (at, actor_id, actor_name, action, details) VALUES (?, NULL, 'Systemet', 'system.cleanup', ?)",
      )
        .bind(
          new Date().toISOString(),
          `Rensade ${bookings.meta.changes} bokning(ar) och ${offers.meta.changes} utlåning(ar) som avslutades för mer än ${BOOKING_DAYS} dagar sedan`,
        )
        .run();
    }
    await env.DB.batch([
      // Marginal på en timme mot databasens spärr, som vägrar ta bort poster yngre än 45 dagar.
      env.DB.prepare("DELETE FROM audit_log WHERE at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?)").bind(
        `-${LOG_DAYS * 24 + 1} hours`,
      ),
      env.DB.prepare('DELETE FROM sessions WHERE expires_at < ?').bind(new Date().toISOString()),
    ]);
  },
} satisfies ExportedHandler<Bindings>;
