// Parkering · Brf Strandudden — klient utan byggsteg.
// Vyer är funktioner som returnerar HTML. Formulär (data-form) och knappar
// (data-action) hanteras via delegerade lyssnare längst ner.

const root = document.getElementById('app');
const toastEl = document.getElementById('toast');

/** Svar från /api/me för inloggad användare. */
let me = null;
/** Senast skapade inbjudningslänk (visas överst i admin/medlemmar). */
let lastInvite = null;

// ---------------------------------------------------------------------------
// Visningsinställningar (tillämpas tidigt av ett skript i index.html)
// ---------------------------------------------------------------------------

const PREFS_KEY = 'strandudden.prefs';
const TEXT_SIZE_LABELS = {
  normal: { label: 'Normal', hint: '100 %' },
  large: { label: 'Stor', hint: '125 %' },
  xlarge: { label: 'Extra stor', hint: '150 %' },
};
const THEME_LABELS = {
  system: { label: 'Som telefonen / datorn', hint: 'Följer ljust/mörkt läge och hög kontrast i systemet' },
  light: { label: 'Ljust', hint: 'Mörk text på ljus bakgrund' },
  dark: { label: 'Mörkt', hint: 'Ljus text på mörk bakgrund' },
  high_contrast: { label: 'Hög kontrast', hint: 'Vit och gul text på svart bakgrund' },
};
const DENSITY_LABELS = {
  comfortable: { label: 'Luftig', hint: 'Stora rutor och gott om plats – lättast att läsa' },
  compact: { label: 'Kompakt', hint: 'Mindre rutor och mer på skärmen samtidigt' },
};

let prefs = { textSize: 'normal', theme: 'system', density: 'comfortable' };

function resolveTheme(theme) {
  if (theme !== 'system') return theme;
  if (matchMedia('(prefers-contrast: more)').matches) return 'high_contrast';
  return matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

/** Tillämpa textstorlek, tema och täthet och kom ihåg dem till nästa besök. */
function applyPrefs(p) {
  prefs = { ...prefs, ...p };
  const el = document.documentElement;
  el.dataset.textSize = prefs.textSize;
  el.dataset.theme = resolveTheme(prefs.theme);
  el.dataset.density = prefs.density;
  const header = getComputedStyle(el).getPropertyValue('--header-bg').trim();
  if (header) document.querySelector('meta[name=theme-color]')?.setAttribute('content', header);
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Privat läge e.d. – serverns kopia gäller ändå.
  }
}

// Följ systemets ändringar så länge temat "Som telefonen / datorn" är valt.
for (const q of ['(prefers-color-scheme: dark)', '(prefers-contrast: more)']) {
  matchMedia(q).addEventListener('change', () => prefs.theme === 'system' && applyPrefs({}));
}
try {
  applyPrefs(JSON.parse(localStorage.getItem(PREFS_KEY) || '{}'));
} catch {
  applyPrefs({});
}

// ---------------------------------------------------------------------------
// Hjälpfunktioner
// ---------------------------------------------------------------------------

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

// Tider är svensk lokal tid med hela timmar, "YYYY-MM-DDTHH:00". Sluttiden är exklusiv.
const fmtDay = (t) =>
  new Date(`${t.slice(0, 10)}T12:00:00Z`)
    .toLocaleDateString('sv-SE', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
    .replace(/\./g, '');
const fmtTime = (t) => t.slice(11, 16);
/** "tis 29 dec 08:00–18:00" eller "tis 29 dec 08:00 – tors 31 dec 18:00" */
const fmtRange = (a, b) =>
  a.slice(0, 10) === b.slice(0, 10)
    ? `${fmtDay(a)} ${fmtTime(a)}–${fmtTime(b)}`
    : `${fmtDay(a)} ${fmtTime(a)} – ${fmtDay(b)} ${fmtTime(b)}`;
const addHours = (t, n) => new Date(Date.parse(`${t}:00Z`) + n * 3600000).toISOString().slice(0, 16);
/** Längd: "5 tim", "1 dygn", "2 dygn 3 tim" */
const duration = (a, b) => {
  const h = Math.round((Date.parse(`${b}:00Z`) - Date.parse(`${a}:00Z`)) / 3600000);
  const d = Math.floor(h / 24);
  const r = h % 24;
  return [d ? `${d} dygn` : '', r ? `${r} tim` : ''].filter(Boolean).join(' ');
};

/** Val av datum och hel timme. Skickas som <prefix>_date + <prefix>_hour. */
function timePicker(legend, prefix, value, { min, max } = {}) {
  const hour = value.slice(11, 13);
  const hours = Array.from({ length: 24 }, (_, i) => String(i).padStart(2, '0'))
    .map((h) => `<option value="${h}" ${h === hour ? 'selected' : ''}>${h}:00</option>`)
    .join('');
  return `<fieldset class="when">
    <legend>${legend}</legend>
    <div class="when-row">
      <input type="date" name="${prefix}_date" value="${value.slice(0, 10)}" required aria-label="${legend}, datum"
        ${min ? `min="${min.slice(0, 10)}"` : ''} ${max ? `max="${max.slice(0, 10)}"` : ''}>
      <select name="${prefix}_hour" required aria-label="${legend}, klockslag">${hours}</select>
    </div>
  </fieldset>`;
}

/** Slår ihop datum + timme från formuläret till "YYYY-MM-DDTHH:00". */
function periodFrom(d) {
  const { start_date, start_hour, end_date, end_hour, ...rest } = d;
  const start_at = `${start_date}T${start_hour}:00`;
  const end_at = `${end_date}T${end_hour}:00`;
  if (end_at <= start_at) throw new Error('Till måste vara efter Från');
  return { ...rest, start_at, end_at };
}
/** Märken för platsens egenskaper (handikapp/laddning). */
const spotTags = (s) =>
  (s.accessible ? '<span class="tag feature accessible"><span aria-hidden="true">♿ </span>Handikappplats</span>' : '') +
  (s.charger ? '<span class="tag feature charger"><span aria-hidden="true">⚡ </span>Laddplats</span>' : '');
const spotTagRow = (s) => (s.accessible || s.charger ? `<div class="tags">${spotTags(s)}</div>` : '');
const checkbox = (icon, label, name, checked) =>
  `<label class="check"><input type="checkbox" name="${name}" ${checked ? 'checked' : ''}> <span aria-hidden="true">${icon}</span> ${label}</label>`;
const telLink = (p) => (p ? `<a href="tel:${esc(p.replace(/[^\d+]/g, ''))}">${esc(p)}</a>` : '');

function toast(msg, type = 'ok') {
  toastEl.textContent = msg;
  toastEl.className = `show ${type}`;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => (toastEl.className = ''), 4000);
}

class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function api(path, { method = 'GET', body, redirectOn401 = true } = {}) {
  const res = await fetch(`/api${path}`, {
    method,
    headers: body !== undefined || method !== 'GET' ? { 'content-type': 'application/json' } : {},
    body: body !== undefined ? JSON.stringify(body) : method !== 'GET' ? '{}' : undefined,
    credentials: 'same-origin',
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && redirectOn401) {
      me = null;
      go('#/login');
    }
    throw new ApiError(res.status, data.error || 'Något gick fel');
  }
  return data;
}

function go(hash) {
  if (location.hash === hash) route();
  else location.hash = hash;
}

function field(label, name, { type = 'text', value = '', required = false, attrs = '', hint = '' } = {}) {
  return `<label class="field"><span>${label}</span>
    <input name="${name}" type="${type}" value="${esc(value)}" ${required ? 'required' : ''} ${attrs}>
    ${hint ? `<small>${hint}</small>` : ''}</label>`;
}

function select(label, name, options, selected, { required = false } = {}) {
  const opts = options
    .map(([v, t]) => `<option value="${esc(v)}" ${String(v) === String(selected ?? '') ? 'selected' : ''}>${esc(t)}</option>`)
    .join('');
  return `<label class="field"><span>${label}</span><select name="${name}" ${required ? 'required' : ''}>${opts}</select></label>`;
}

const svg = (d) => `<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false">${d}</svg>`;
const ICON = {
  home: svg('<path d="M3 11l9-7 9 7v9a1 1 0 0 1-1 1h-5v-6h-6v6H4a1 1 0 0 1-1-1z"/>'),
  car: svg('<path d="M5 11l1.5-4.5A2 2 0 0 1 8.4 5h7.2a2 2 0 0 1 1.9 1.5L19 11m-14 0h14a2 2 0 0 1 2 2v4h-2v2h-3v-2H8v2H5v-2H3v-4a2 2 0 0 1 2-2zm2 3h.01M17 14h.01"/>'),
  cog: svg('<path d="M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"/><path d="M19.4 15a1.7 1.7 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-1.8-.3 1.7 1.7 0 0 0-1 1.5V21a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-1.1-1.5 1.7 1.7 0 0 0-1.8.3l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.7 1.7 0 0 0 .3-1.8 1.7 1.7 0 0 0-1.5-1H3a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.5-1.1 1.7 1.7 0 0 0-.3-1.8l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.7 1.7 0 0 0 1.8.3H9a1.7 1.7 0 0 0 1-1.5V3a2 2 0 1 1 4 0v.1a1.7 1.7 0 0 0 1 1.5 1.7 1.7 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0-.3 1.8V9a1.7 1.7 0 0 0 1.5 1H21a2 2 0 1 1 0 4h-.1a1.7 1.7 0 0 0-1.5 1z"/>'),
  user: svg('<path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/>'),
};

function layout(active, content) {
  const tab = (href, key, label, icon) =>
    `<a href="${href}" ${active === key ? 'aria-current="page"' : ''}>${icon}<span>${label}</span></a>`;
  return `
    <a href="#main" class="skip-link" data-action="skip">Hoppa till innehållet</a>
    <header class="top"><a href="#/" class="brand"><img src="/icon.svg" alt=""> Parkering <span>Strandudden</span></a></header>
    <main id="main" tabindex="-1">${content}</main>
    <nav class="tabs" aria-label="Huvudmeny">
      ${tab('#/', 'home', 'Hem', ICON.home)}
      ${tab('#/lediga', 'available', 'Lediga', ICON.car)}
      ${me.user.role === 'admin' ? tab('#/admin/platser', 'admin', 'Admin', ICON.cog) : ''}
      ${tab('#/profil', 'profile', 'Profil', ICON.user)}
    </nav>`;
}

function authLayout(content) {
  return `<main class="auth" id="main" tabindex="-1"><img src="/icon.svg" alt="" class="logo"><h1>Parkering</h1><p class="muted">Brf Strandudden</p>${content}</main>`;
}

// ---------------------------------------------------------------------------
// Vyer: inloggning, installation, inbjudan
// ---------------------------------------------------------------------------

async function viewLogin() {
  const { needsSetup } = await api('/setup', { redirectOn401: false });
  if (needsSetup) return go('#/setup');
  return authLayout(`
    <form data-form="login" class="card">
      ${field('E-post', 'email', { type: 'email', required: true, attrs: 'autocomplete="username" inputmode="email"' })}
      ${field('Lösenord', 'password', { type: 'password', required: true, attrs: 'autocomplete="current-password"' })}
      <button type="submit" class="btn primary block">Logga in</button>
    </form>
    <p class="center"><a href="#/glomt">Glömt lösenordet?</a></p>
    <p class="muted small center">Inget konto? Kontakta styrelsen.</p>`);
}

let forgotSentTo = null;
async function viewForgot() {
  if (forgotSentTo) {
    const to = forgotSentTo;
    forgotSentTo = null;
    return authLayout(`<div class="card" role="status">
      <h2>Kolla din e-post</h2>
      <p>Om <strong>${esc(to)}</strong> finns registrerad får du strax ett mejl med en länk för att välja nytt lösenord. Länken gäller i 2 timmar.</p>
      <p class="muted small">Inget mejl? Titta i skräpposten, eller kontakta styrelsen.</p>
      <a class="btn block" href="#/login">Till inloggningen</a>
    </div>`);
  }
  return authLayout(`
    <form data-form="forgot" class="card">
      <h2>Glömt lösenordet?</h2>
      <p class="muted small">Ange din e-postadress så skickar vi en länk där du kan välja ett nytt lösenord.</p>
      ${field('E-post', 'email', { type: 'email', required: true, attrs: 'autocomplete="username" inputmode="email"' })}
      <button type="submit" class="btn primary block">Skicka länk</button>
    </form>
    <p class="center"><a href="#/login">Tillbaka till inloggningen</a></p>`);
}

async function viewSetup() {
  const { needsSetup } = await api('/setup', { redirectOn401: false });
  if (!needsSetup) return go('#/login');
  return authLayout(`
    <form data-form="setup" class="card">
      <h2>Skapa första administratören</h2>
      <p class="muted small">Installationskoden är den hemlighet (SETUP_TOKEN) som sattes vid driftsättningen.</p>
      ${field('Installationskod', 'token', { type: 'password', required: true })}
      ${field('Namn', 'name', { required: true, attrs: 'autocomplete="name" maxlength="60"' })}
      ${field('E-post', 'email', { type: 'email', required: true, attrs: 'autocomplete="username"' })}
      ${field('Telefon', 'phone', { type: 'tel', attrs: 'autocomplete="tel"' })}
      ${field('Lösenord', 'password', { type: 'password', required: true, attrs: 'minlength="8" autocomplete="new-password"', hint: 'Minst 8 tecken' })}
      <button type="submit" class="btn primary block">Skapa konto</button>
    </form>`);
}

async function viewInvite(token) {
  let info;
  try {
    info = await api('/invite/check', { method: 'POST', body: { token }, redirectOn401: false });
  } catch (e) {
    return authLayout(`<div class="card"><p>${esc(e.message)}</p><a class="btn block" href="#/login">Till inloggningen</a></div>`);
  }
  return authLayout(`
    <form data-form="invite" class="card">
      <h2>${info.active ? `Välj nytt lösenord, ${esc(info.name)}` : `Välkommen ${esc(info.name)}!`}</h2>
      <p class="muted small">Välj ett lösenord för <strong>${esc(info.email)}</strong>.</p>
      <input type="hidden" name="token" value="${esc(token)}">
      <input type="email" name="username" value="${esc(info.email)}" autocomplete="username" hidden>
      ${field('Lösenord', 'password', { type: 'password', required: true, attrs: 'minlength="8" autocomplete="new-password"', hint: 'Minst 8 tecken' })}
      ${field('Upprepa lösenord', 'password2', { type: 'password', required: true, attrs: 'minlength="8" autocomplete="new-password"' })}
      <button type="submit" class="btn primary block">Spara och logga in</button>
    </form>`);
}

// ---------------------------------------------------------------------------
// Vyer: medlem
// ---------------------------------------------------------------------------

function offerItem(o) {
  const bookings = o.bookings
    .map(
      (b) => `
      <li class="booking">
        <div><strong>${fmtRange(b.start_at, b.end_at)}</strong> · ${esc(b.name)}</div>
        <div class="muted small"><span class="reg">${esc(b.reg_number)}</span> ${telLink(b.phone)}</div>
        <button class="link danger small" data-action="cancelBooking" data-id="${b.id}"
          data-confirm="Avboka ${esc(b.name)}s bokning? Kontakta gärna bokaren också.">Avboka</button>
      </li>`,
    )
    .join('');
  return `
    <li class="offer">
      <div class="row-between">
        <div><strong>${fmtRange(o.start_at, o.end_at)}</strong> <span class="muted small">(${duration(o.start_at, o.end_at)})</span></div>
        ${o.bookings.length ? '' : `<button class="link danger small" data-action="deleteOffer" data-id="${o.id}" data-confirm="Ta bort perioden?">Ta bort</button>`}
      </div>
      ${o.note ? `<div class="muted small">${esc(o.note)}</div>` : ''}
      ${bookings ? `<ul class="bookings">${bookings}</ul>` : '<div class="muted small">Inga bokningar ännu</div>'}
    </li>`;
}

async function viewHome() {
  const { user, spots, queue, offers, bookings, now } = me;
  const offerStart = addHours(now, 1);
  let html = `<h1>Hej ${esc(user.name.split(' ')[0])}!</h1>${user.apartment ? `<p class="muted lead">Lägenhet ${esc(user.apartment)}</p>` : ''}`;

  for (const s of spots) {
    const so = offers.filter((o) => o.spot_id === s.id);
    html += `
      <section class="card">
        <div class="spot-head">
          <div class="spot-badge">${esc(s.number)}</div>
          <div><h2>Din parkeringsplats</h2>${s.description ? `<p class="muted small">${esc(s.description)}</p>` : ''}${spotTagRow(s)}</div>
        </div>
        <details class="expand">
          <summary class="btn primary block">Låna ut platsen när du är borta</summary>
          <form data-form="offer" class="stack">
            <input type="hidden" name="spot_id" value="${s.id}">
            <div class="whens">
              ${timePicker('Från', 'start', offerStart, { min: now })}
              ${timePicker('Till', 'end', addHours(offerStart, 24), { min: now })}
            </div>
            <p class="muted small">Hela timmar. Platsen är ledig från starttiden fram till sluttiden.</p>
            ${field('Meddelande (valfritt)', 'note', { attrs: 'maxlength="300" placeholder="t.ex. Lämna nyckeln i brevlådan"' })}
            <button type="submit" class="btn primary block">Lägg ut platsen</button>
          </form>
        </details>
        ${so.length ? `<h3>Utlånade perioder</h3><ul class="plain">${so.map(offerItem).join('')}</ul>` : ''}
      </section>`;
  }

  if (!spots.length) {
    html += `<section class="card">
      <h2>Parkeringskön</h2>
      ${
        queue
          ? `<p class="big">Du står på plats <strong>${queue.pos}</strong> av ${queue.total} i kön.</p>`
          : '<p>Du har ingen parkeringsplats och står inte i kön. Kontakta styrelsen om du vill ställa dig i kö.</p>'
      }
      <p class="muted small">Under tiden kan du låna grannarnas platser när de är borta.</p>
      <a href="#/lediga" class="btn block">Se lediga platser</a>
    </section>`;
  }

  html += `<section class="card"><h2>Mina bokningar</h2>${
    bookings.length
      ? `<ul class="plain">${bookings
          .map(
            (b) => `
        <li class="offer">
          <div class="spot-head small">
            <div class="spot-badge sm">${esc(b.spot_number)}</div>
            <div>
              <strong>${fmtRange(b.start_at, b.end_at)}</strong>
              <div class="muted small"><span class="reg">${esc(b.reg_number)}</span>${b.owner_name ? ` · Utlånad av ${esc(b.owner_name)} ${telLink(b.owner_phone)}` : ''}</div>
              ${b.note ? `<div class="muted small">${esc(b.note)}</div>` : ''}
              ${b.spot_description ? `<div class="muted small">${esc(b.spot_description)}</div>` : ''}
              ${spotTagRow(b)}
            </div>
          </div>
          <button class="link danger small" data-action="cancelBooking" data-id="${b.id}" data-confirm="Avboka plats ${esc(b.spot_number)}?">Avboka</button>
        </li>`,
          )
          .join('')}</ul>`
      : `<p class="muted">Du har inga kommande bokningar.</p><a href="#/lediga" class="btn block">Hitta en ledig plats</a>`
  }</section>`;

  return layout('home', html);
}

async function viewAvailable() {
  const offers = await api('/available');
  const { user } = me;
  let html = `<h1>Lediga platser</h1><p class="muted">Platser som grannar lånar ut. Tryck på en period för att boka.</p>`;
  if (!offers.length) {
    html += `<div class="card empty"><p>Just nu finns inga lediga platser att låna.</p></div>`;
  }
  for (const o of offers) {
    html += `<section class="card">
      <div class="spot-head">
        <div class="spot-badge">${esc(o.spot_number)}</div>
        <div>
          <h2>Plats ${esc(o.spot_number)}${o.own ? ' <span class="tag">Din plats</span>' : ''}</h2>
          <p class="muted small">${o.owner_name ? `Utlånad av ${esc(o.owner_name)}` : ''}${o.spot_description ? ` · ${esc(o.spot_description)}` : ''}</p>
          ${spotTagRow(o)}
          ${o.note ? `<p class="small">${esc(o.note)}</p>` : ''}
        </div>
      </div>
      ${o.free
        .map((f) =>
          o.own
            ? `<div class="period"><span>${fmtRange(f.start, f.end)}</span><span class="muted small">${duration(f.start, f.end)}</span></div>`
            : `<details class="period-book">
          <summary><span>${fmtRange(f.start, f.end)} <span class="muted small">· ${duration(f.start, f.end)}</span></span><span class="btn small primary">Boka</span></summary>
          <form data-form="book" class="stack">
            <input type="hidden" name="offer_id" value="${o.id}">
            <div class="whens">
              ${timePicker('Från', 'start', f.start, { min: f.start, max: f.end })}
              ${timePicker('Till', 'end', f.end, { min: f.start, max: f.end })}
            </div>
            <p class="muted small">Du kan boka hela eller delar av tiden, i hela timmar.</p>
            ${field('Ditt telefonnummer', 'phone', { type: 'tel', value: user.phone ?? '', required: true, attrs: 'autocomplete="tel" inputmode="tel"' })}
            ${field('Bilens registreringsnummer', 'reg_number', { required: true, attrs: 'autocapitalize="characters" autocomplete="off" placeholder="ABC 123" maxlength="10" class="reg-input"' })}
            <button type="submit" class="btn primary block">Boka plats ${esc(o.spot_number)}</button>
          </form>
        </details>`,
        )
        .join('')}
    </section>`;
  }
  return layout('available', html);
}

function optionGroup(legend, name, labels, value) {
  return `<fieldset class="options">
    <legend>${legend}</legend>
    <div class="option-grid">
      ${Object.entries(labels)
        .map(
          ([key, { label, hint }]) => `
        <label class="option">
          <input type="radio" name="${name}" value="${key}" data-pref ${key === value ? 'checked' : ''}>
          <span><strong>${label}</strong><small>${hint}</small></span>
        </label>`,
        )
        .join('')}
    </div>
  </fieldset>`;
}

async function viewProfile() {
  const { user } = me;
  return layout(
    'profile',
    `<h1>Profil</h1>
    <section class="card" aria-labelledby="account-title">
      <h2 id="account-title">Mitt konto</h2>
      <dl class="facts">
        <div><dt>Lägenhet</dt><dd>${user.apartment ? esc(user.apartment) : '<span class="muted">Inte angiven</span>'}</dd></div>
        <div><dt>E-post</dt><dd>${esc(user.email)}</dd></div>
        <div><dt>Parkering</dt><dd>${
          me.spots.length
            ? me.spots.map((s) => `Plats ${esc(s.number)}`).join(', ')
            : me.queue
              ? `Står i kön (plats ${me.queue.pos} av ${me.queue.total})`
              : '<span class="muted">Ingen plats</span>'
        }</dd></div>
      </dl>
      <p class="muted small">Lägenhet, e-post och parkering ändras av styrelsen. Hör av dig till dem om något är fel.</p>
    </section>
    <form data-form="profile" class="card stack" aria-labelledby="contact-title">
      <h2 id="contact-title">Namn och telefon</h2>
      ${field('Namn', 'name', { value: user.name, required: true, attrs: 'autocomplete="name" maxlength="60"' })}
      ${field('Telefon', 'phone', { type: 'tel', value: user.phone ?? '', attrs: 'autocomplete="tel"', hint: 'Visas för grannar som bokar din plats eller vars plats du bokar.' })}
      <button type="submit" class="btn primary block">Spara</button>
    </form>
    <section class="card" aria-labelledby="prefs-title">
      <h2 id="prefs-title">Visning och tillgänglighet</h2>
      <p class="muted small">Ändras direkt och följer med ditt konto till andra enheter.</p>
      <div class="stack">
        ${optionGroup('Textstorlek', 'textSize', TEXT_SIZE_LABELS, prefs.textSize)}
        ${optionGroup('Färgtema', 'theme', THEME_LABELS, prefs.theme)}
        ${optionGroup('Visning', 'density', DENSITY_LABELS, prefs.density)}
      </div>
    </section>
    <details class="card expand">
      <summary><h2>Byt lösenord</h2></summary>
      <form data-form="password" class="stack">
        <input type="email" name="username" value="${esc(user.email)}" autocomplete="username" hidden>
        ${field('Nuvarande lösenord', 'current', { type: 'password', required: true, attrs: 'autocomplete="current-password"' })}
        ${field('Nytt lösenord', 'password', { type: 'password', required: true, attrs: 'minlength="8" autocomplete="new-password"', hint: 'Minst 8 tecken' })}
        <button type="submit" class="btn block">Byt lösenord</button>
      </form>
    </details>
    <button class="btn block outline" data-action="logout">Logga ut</button>`,
  );
}

// ---------------------------------------------------------------------------
// Vyer: admin
// ---------------------------------------------------------------------------

/**
 * En plats och en köplats per lägenhet. Hushåll = medlemmar med samma lägenhet
 * (utan hänsyn till skiftläge/mellanslag); utan lägenhet räknas personen för sig.
 */
const aptKey = (a) => (a ?? '').toLowerCase().replace(/\s+/g, '');
function households(users) {
  const byKey = new Map();
  for (const u of users) {
    const key = aptKey(u.apartment) || `#${u.id}`;
    const h = byKey.get(key) ?? { apartment: u.apartment, spots: [], queued: null };
    if (u.spots) h.spots.push(...u.spots.split(', '));
    if (u.queue_pos) h.queued = u.name;
    byKey.set(key, h);
  }
  return (u) => byKey.get(aptKey(u.apartment) || `#${u.id}`);
}

function adminLayout(active, content) {
  const titles = { spots: 'Platser', users: 'Medlemmar', queue: 'Parkeringskö', log: 'Logg' };
  const t = (href, key, label) => `<a href="${href}" ${active === key ? 'aria-current="page"' : ''}>${label}</a>`;
  return layout(
    'admin',
    `<h1 class="visually-hidden">Administration – ${titles[active]}</h1>
    <nav class="subtabs" aria-label="Administration">${t('#/admin/platser', 'spots', 'Platser')}${t('#/admin/medlemmar', 'users', 'Medlemmar')}${t('#/admin/ko', 'queue', 'Kö')}${t('#/admin/logg', 'log', 'Logg')}</nav>${content}`,
  );
}

async function viewAdminSpots() {
  const [spots, users] = await Promise.all([api('/admin/spots'), api('/admin/users')]);
  const free = spots.filter((s) => !s.user_id).length;
  const home = households(users);
  const queueLength = users.filter((u) => u.queue_pos).length;
  const userOpts = (spot) => [
    ['', '– Ledig –'],
    ...users.map((u) => {
      const others = home(u).spots.filter((n) => n !== spot.number);
      return [u.id, `${u.name}${u.apartment ? ` (${u.apartment})` : ''}${others.length && u.id !== spot.user_id ? ` – har redan plats ${others.join(', ')}` : ''}`];
    }),
  ];
  return adminLayout(
    'spots',
    `<div class="stats">
      <div><strong>${spots.length}</strong><span>platser</span></div>
      <div><strong>${spots.length - free}</strong><span>uthyrda</span></div>
      <div><strong>${free}</strong><span>lediga</span></div>
    </div>
    <details class="card expand" ${spots.length ? '' : 'open'}>
      <summary><h2>Lägg till platser</h2></summary>
      <form data-form="addSpots" class="stack">
        ${field('Platsnummer', 'numbers', { required: true, attrs: 'placeholder="1-40, 45, G1-G5"', hint: 'Ange intervall och/eller enskilda nummer, separerade med kommatecken.' })}
        ${field('Beskrivning (valfri)', 'description', { attrs: 'placeholder="t.ex. Garage, närmast entrén"' })}
        <div class="checks">
          ${checkbox('♿', 'Handikappplats', 'accessible', false)}
          ${checkbox('⚡', 'Laddplats', 'charger', false)}
        </div>
        <small class="muted">Gäller alla platser du lägger till nu. Det går att ändra per plats efteråt.</small>
        <button type="submit" class="btn primary block">Lägg till</button>
      </form>
    </details>
    <ul class="plain list">
      ${spots
        .map(
          (s) => `
        <li><details class="item">
          <summary>
            <div class="spot-badge sm ${s.user_id ? '' : 'free'}">${esc(s.number)}</div>
            <div class="grow">${s.user_name ? esc(s.user_name) : '<span class="muted">Ledig</span>'}
              ${s.description ? `<div class="muted small">${esc(s.description)}</div>` : ''}
              ${spotTagRow(s)}</div>
          </summary>
          <form data-form="editSpot" class="stack">
            <input type="hidden" name="id" value="${s.id}">
            <div class="two">
              ${field('Nummer', 'number', { value: s.number, required: true })}
              ${field('Beskrivning', 'description', { value: s.description ?? '' })}
            </div>
            <div class="checks">
              ${checkbox('♿', 'Handikappplats', 'accessible', s.accessible)}
              ${checkbox('⚡', 'Laddplats', 'charger', s.charger)}
            </div>
            ${select('Innehavare', 'user_id', userOpts(s), s.user_id)}
            <small class="muted">En plats per lägenhet. ${queueLength ? `En extra plats kan inte tilldelas så länge någon står i kön (${queueLength} st).` : 'Kön är tom, så en lägenhet kan få en extra plats.'}</small>
            <div class="row-between">
              <button type="submit" class="btn primary">Spara</button>
              <button type="button" class="link danger" data-action="deleteSpot" data-id="${s.id}" data-confirm="Ta bort plats ${esc(s.number)}? Utlåningar och bokningar för platsen försvinner också.">Ta bort plats</button>
            </div>
          </form>
        </details></li>`,
        )
        .join('')}
    </ul>
    ${spots.length ? '' : '<p class="muted center">Inga platser upplagda ännu.</p>'}`,
  );
}

function inviteBox() {
  if (!lastInvite) return '';
  const { emailed, wantedEmail, email } = lastInvite;
  const status = emailed
    ? `<p role="status"><strong><span aria-hidden="true">✓ </span>Mejl skickat till ${esc(email)}.</strong> Du kan också dela länken själv, t.ex. via SMS.</p>`
    : wantedEmail
      ? `<p role="alert" class="warn-text"><strong><span aria-hidden="true">⚠ </span>Mejlet kunde inte skickas till ${esc(email)}.</strong> Dela länken själv i stället (SMS, mejl).</p>`
      : '<p class="small">Skicka länken till medlemmen (SMS, mejl).</p>';
  return `<section class="card highlight">
    <h2>Länk till ${esc(lastInvite.name)}</h2>
    ${status}
    <p class="small muted">Länken gäller i ${lastInvite.hours >= 48 ? `${Math.round(lastInvite.hours / 24)} dagar` : `${lastInvite.hours} timmar`} och kan bara användas en gång. En ny länk gör den gamla ogiltig.</p>
    <input class="copy" readonly value="${esc(lastInvite.url)}" aria-label="Inbjudningslänk" data-action="selectAll">
    <div class="row-between">
      <button class="btn primary" data-action="shareInvite">${navigator.share ? 'Dela' : 'Kopiera'}</button>
      <button class="link" data-action="closeInvite">Stäng</button>
    </div>
  </section>`;
}

async function viewAdminUsers() {
  const users = await api('/admin/users');
  const home = households(users);
  const roleOpts = [['member', 'Medlem'], ['admin', 'Administratör']];
  return adminLayout(
    'users',
    `${inviteBox()}
    <details class="card expand" ${users.length > 1 ? '' : 'open'}>
      <summary><h2>Lägg till medlem</h2></summary>
      <form data-form="addUser" class="stack">
        ${field('Namn', 'name', { required: true, attrs: 'maxlength="60"' })}
        ${field('E-post', 'email', { type: 'email', required: true })}
        <div class="two">
          ${field('Telefon', 'phone', { type: 'tel' })}
          ${field('Lägenhet', 'apartment', { attrs: 'placeholder="t.ex. 1102"' })}
        </div>
        ${select('Roll', 'role', roleOpts, 'member')}
        <label class="check"><input type="checkbox" name="queue"> Ställ i parkeringskön</label>
        <label class="check"><input type="checkbox" name="send_invite" checked> Skicka inbjudan via e-post</label>
        <button type="submit" class="btn primary block">Skapa och få inbjudningslänk</button>
      </form>
    </details>
    <ul class="plain list">
      ${users
        .map(
          (u) => `
        <li><details class="item">
          <summary>
            <div class="grow">
              <strong>${esc(u.name)}</strong> ${u.apartment ? `<span class="muted small">${esc(u.apartment)}</span>` : ''}
              <div class="tags">
                ${u.role === 'admin' ? '<span class="tag">Admin</span>' : ''}
                ${u.spots ? `<span class="tag ok">Plats ${esc(u.spots)}</span>` : ''}
                ${u.queue_pos ? `<span class="tag">Kö #${u.queue_pos}</span>` : ''}
                ${!u.spots && home(u).spots.length ? `<span class="tag">Lägenheten har plats ${esc(home(u).spots.join(', '))}</span>` : ''}
                ${!u.queue_pos && !home(u).spots.length && home(u).queued ? `<span class="tag">${esc(home(u).queued)} står i kön</span>` : ''}
                ${u.active ? '' : '<span class="tag warn">Ej aktiverad</span>'}
              </div>
            </div>
          </summary>
          <form data-form="editUser" class="stack">
            <input type="hidden" name="id" value="${u.id}">
            ${field('Namn', 'name', { value: u.name, required: true, attrs: 'maxlength="60"' })}
            ${field('E-post', 'email', { type: 'email', value: u.email, required: true })}
            <div class="two">
              ${field('Telefon', 'phone', { type: 'tel', value: u.phone ?? '' })}
              ${field('Lägenhet', 'apartment', { value: u.apartment ?? '' })}
            </div>
            ${select('Roll', 'role', roleOpts, u.role)}
            <button type="submit" class="btn primary block">Spara</button>
            <div class="actions">
              <button type="button" class="btn small" data-action="invite" data-send="1" data-id="${u.id}" data-name="${esc(u.name)}">${u.active ? 'Mejla länk för nytt lösenord' : 'Mejla inbjudan'}</button>
              <button type="button" class="btn small" data-action="invite" data-id="${u.id}" data-name="${esc(u.name)}">Visa länk att dela</button>
              ${!home(u).spots.length && !home(u).queued ? `<button type="button" class="btn small" data-action="enqueue" data-id="${u.id}">Ställ i kö</button>` : ''}
              ${u.id === me.user.id ? '' : `<button type="button" class="link danger small" data-action="deleteUser" data-id="${u.id}" data-confirm="Ta bort ${esc(u.name)}? Medlemmens plats blir ledig och bokningar tas bort.">Ta bort</button>`}
            </div>
          </form>
        </details></li>`,
        )
        .join('')}
    </ul>`,
  );
}

async function viewAdminQueue() {
  const [queue, spots, users] = await Promise.all([api('/admin/queue'), api('/admin/spots'), api('/admin/users')]);
  const free = spots.filter((s) => !s.user_id);
  const home = households(users);
  const candidates = users.filter((u) => !home(u).spots.length && !home(u).queued);
  // Lägenheter med extra plats (tilldelad när kön var tom) – värt att se över när kön inte är tom
  const extras = [...new Set(users.filter((u) => home(u).spots.length > 1).map((u) => home(u)))];
  return adminLayout(
    'queue',
    `<div class="stats">
      <div><strong>${queue.length}</strong><span>i kön</span></div>
      <div><strong>${free.length}</strong><span>lediga platser</span></div>
    </div>
    ${
      candidates.length
        ? `<form data-form="enqueue" class="card stack">
        <h2>Ställ medlem i kön</h2>
        ${select('Medlem', 'user_id', [['', 'Välj…'], ...candidates.map((u) => [u.id, `${u.name}${u.apartment ? ` (${u.apartment})` : ''}`])], '', { required: true })}
        <button type="submit" class="btn block">Lägg sist i kön</button>
      </form>`
        : ''
    }
    ${
      queue.length && extras.length
        ? `<div class="card notice" role="note"><h2>Lägenheter med mer än en plats</h2>
        <p class="small">Det är en plats per lägenhet. De här fick en extra plats när kön var tom. Nu när någon står i kön kan det vara dags att se över dem.</p>
        <ul class="small">${extras.map((h) => `<li>${h.apartment ? `Lägenhet ${esc(h.apartment)}` : 'Utan lägenhet'}: plats ${esc(h.spots.join(', '))}</li>`).join('')}</ul></div>`
        : ''
    }
    ${queue.length ? '' : '<p class="muted center">Kön är tom.</p>'}
    <p class="small muted">En plats och en köplats per lägenhet. Medlemmar vars lägenhet redan har plats eller står i kön kan inte ställas i kön.</p>
    <ol class="plain list queue">
      ${queue
        .map(
          (q, i) => `
        <li class="card">
          <div class="row-between">
            <div class="queue-pos">${i + 1}</div>
            <div class="grow">
              <strong>${esc(q.name)}</strong> ${q.apartment ? `<span class="muted small">${esc(q.apartment)}</span>` : ''}
              <div class="muted small">I kön sedan ${new Date(q.added_at.replace(' ', 'T') + 'Z').toLocaleDateString('sv-SE')} ${telLink(q.phone)}</div>
            </div>
            <div class="updown">
              <button class="icon-btn" data-action="moveQueue" data-id="${q.user_id}" data-dir="up" ${i === 0 ? 'disabled' : ''} aria-label="Flytta upp ${esc(q.name)}"><span aria-hidden="true">▲</span></button>
              <button class="icon-btn" data-action="moveQueue" data-id="${q.user_id}" data-dir="down" ${i === queue.length - 1 ? 'disabled' : ''} aria-label="Flytta ner ${esc(q.name)}"><span aria-hidden="true">▼</span></button>
            </div>
          </div>
          ${
            free.length
              ? `<form data-form="assign" class="inline">
            <input type="hidden" name="user_id" value="${q.user_id}">
            <select name="spot_id" required aria-label="Tilldela plats till ${esc(q.name)}"><option value="">Tilldela plats…</option>${free.map((s) => `<option value="${s.id}">Plats ${esc(s.number)}</option>`).join('')}</select>
            <button type="submit" class="btn small primary">Tilldela</button>
          </form>`
              : ''
          }
          <button class="link danger small" data-action="dequeue" data-id="${q.user_id}" data-confirm="Ta bort ${esc(q.name)} ur kön?">Ta bort ur kön</button>
        </li>`,
        )
        .join('')}
    </ol>`,
  );
}

const LOG_CATEGORIES = [
  ['', 'Alla händelser'],
  ['auth', 'Inloggning'],
  ['account', 'Konton'],
  ['offer', 'Utlåning'],
  ['booking', 'Bokningar'],
  ['member', 'Medlemmar'],
  ['spot', 'Platser'],
  ['queue', 'Kö'],
  ['security', 'Säkerhet'],
  ['system', 'Systemet'],
];
const LOG_ACTIONS = {
  'auth.setup': 'Appen installerad',
  'auth.login': 'Loggade in',
  'auth.login_failed': 'Misslyckad inloggning',
  'auth.locked': 'Konto spärrat',
  'auth.logout': 'Loggade ut',
  'auth.reset_requested': 'Bad om nytt lösenord',
  'auth.password_set': 'Valde lösenord via länk',
  'account.profile': 'Ändrade sina uppgifter',
  'account.password': 'Bytte lösenord',
  'offer.create': 'Lånade ut plats',
  'offer.delete': 'Tog bort utlåning',
  'booking.create': 'Bokade plats',
  'booking.cancel': 'Avbokade',
  'booking.auto_cancel': 'Automatisk avbokning',
  'member.create': 'Lade till medlem',
  'member.update': 'Ändrade medlem',
  'member.delete': 'Tog bort medlem',
  'member.invite': 'Skickade länk',
  'spot.create': 'Lade till platser',
  'spot.update': 'Ändrade plats',
  'spot.delete': 'Tog bort plats',
  'queue.add': 'Ställde i kön',
  'queue.move': 'Flyttade i kön',
  'queue.remove': 'Tog bort ur kön',
  'queue.assign': 'Tilldelade plats från kön',
  'security.denied': 'Nekad åtgärd',
  'system.cleanup': 'Automatisk rensning',
};
const LOG_WARN = new Set(['auth.login_failed', 'auth.locked', 'security.denied']);
let logFilter = { kat: '', q: '', limit: 100 };

const stockholm = (iso, opts) => new Date(iso).toLocaleString('sv-SE', { timeZone: 'Europe/Stockholm', ...opts });

async function viewAdminLog() {
  const p = new URLSearchParams({ limit: logFilter.limit });
  if (logFilter.kat) p.set('kat', logFilter.kat);
  if (logFilter.q) p.set('q', logFilter.q);
  const { entries, more, days } = await api(`/admin/log?${p}`);
  let day = '';
  const rows = entries
    .map((e) => {
      const d = stockholm(e.at, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' });
      const heading = d !== day ? `</ol><h2 class="log-day">${esc(d)}</h2><ol class="plain log">` : '';
      day = d;
      const warn = LOG_WARN.has(e.action);
      return `${heading}<li class="log-entry${warn ? ' warn' : ''}">
        <time datetime="${esc(e.at)}">${esc(stockholm(e.at, { hour: '2-digit', minute: '2-digit' }))}</time>
        <div>
          <strong>${warn ? '<span class="visually-hidden">Varning: </span>' : ''}${esc(LOG_ACTIONS[e.action] ?? e.action)}</strong>
          <span class="muted"> · ${esc(e.actor_name ?? 'okänd')}</span>
          ${e.details ? `<div class="small">${esc(e.details)}</div>` : ''}
          ${e.ip ? `<div class="small muted">IP ${esc(e.ip)}</div>` : ''}
        </div>
      </li>`;
    })
    .join('');
  return adminLayout(
    'log',
    `<form data-form="logFilter" class="card stack" role="search" aria-label="Filtrera loggen">
      ${select('Visa', 'kat', LOG_CATEGORIES, logFilter.kat)}
      ${field('Sök namn, plats, regnummer eller IP', 'q', { type: 'search', value: logFilter.q, attrs: 'maxlength="100"' })}
      <button type="submit" class="btn block">Filtrera</button>
    </form>
    <p class="small muted">Loggen visar vad som hänt i appen de senaste ${days} dagarna. Den kan inte ändras, och äldre händelser rensas automatiskt.</p>
    ${entries.length ? `<ol class="plain log">${rows}</ol>`.replace('<ol class="plain log"></ol>', '') : '<p class="card empty">Inga händelser.</p>'}
    ${more ? '<button class="btn block" data-action="moreLog">Visa äldre händelser</button>' : ''}`,
  );
}

// ---------------------------------------------------------------------------
// Formulär och knappar
// ---------------------------------------------------------------------------

const forms = {
  logFilter(d) {
    logFilter = { kat: d.kat ?? '', q: (d.q ?? '').trim(), limit: 100 };
  },
  async forgot(d) {
    await api('/forgot', { method: 'POST', body: d, redirectOn401: false });
    forgotSentTo = d.email;
  },
  async login(d) {
    await api('/login', { method: 'POST', body: d, redirectOn401: false });
    go('#/');
    return false;
  },
  async setup(d) {
    await api('/setup', { method: 'POST', body: d });
    toast('Välkommen! Börja med att lägga upp platserna.');
    go('#/admin/platser');
    return false;
  },
  async invite(d) {
    if (d.password !== d.password2) throw new Error('Lösenorden matchar inte');
    await api('/invite', { method: 'POST', body: { token: d.token, password: d.password } });
    toast('Klart! Du är inloggad.');
    go('#/');
    return false;
  },
  async offer(d) {
    await api('/offers', { method: 'POST', body: periodFrom(d) });
    toast('Platsen är utlagd. Tack för att du delar!');
  },
  async book(d) {
    await api('/bookings', { method: 'POST', body: periodFrom(d) });
    toast('Bokat! Du hittar bokningen under Hem.');
    go('#/');
    return false;
  },
  async profile(d) {
    await api('/me', { method: 'PUT', body: d });
    toast('Sparat');
  },
  async password(d) {
    await api('/me/password', { method: 'POST', body: d });
    toast('Lösenordet är bytt');
  },
  async addSpots(d) {
    const r = await api('/admin/spots', { method: 'POST', body: d });
    toast(`${r.created} plats(er) tillagda${r.skipped ? `, ${r.skipped} fanns redan` : ''}`);
  },
  async editSpot(d) {
    await api(`/admin/spots/${d.id}`, { method: 'PUT', body: d });
    toast('Platsen är sparad');
  },
  async addUser(d) {
    const wantedEmail = d.send_invite === 'on';
    const r = await api('/admin/users', { method: 'POST', body: { ...d, queue: d.queue === 'on', send_invite: wantedEmail } });
    lastInvite = { name: d.name, url: r.inviteUrl, emailed: r.emailed, wantedEmail, email: r.email, hours: r.hours };
    toast(r.emailed ? 'Medlemmen är skapad och inbjudan mejlad' : 'Medlemmen är skapad');
    window.scrollTo(0, 0);
  },
  async editUser(d) {
    await api(`/admin/users/${d.id}`, { method: 'PUT', body: d });
    toast('Sparat');
  },
  async enqueue(d) {
    await api('/admin/queue', { method: 'POST', body: d });
    toast('Tillagd i kön');
  },
  async assign(d) {
    await api(`/admin/queue/${d.user_id}/assign`, { method: 'POST', body: d });
    toast('Platsen är tilldelad');
  },
};

const actions = {
  moreLog() {
    logFilter.limit = Math.min(logFilter.limit + 200, 1000);
  },
  selectAll(_, el) {
    el.select();
    return false;
  },
  reload() {
    location.reload();
    return false;
  },
  skip() {
    document.getElementById('main')?.focus();
    return false;
  },
  async logout() {
    await api('/logout', { method: 'POST' });
    me = null;
    go('#/login');
    return false;
  },
  async deleteOffer({ id }) {
    await api(`/offers/${id}`, { method: 'DELETE' });
    toast('Perioden är borttagen');
  },
  async cancelBooking({ id }) {
    await api(`/bookings/${id}`, { method: 'DELETE' });
    toast('Bokningen är avbokad');
  },
  async deleteSpot({ id }) {
    await api(`/admin/spots/${id}`, { method: 'DELETE' });
    toast('Platsen är borttagen');
  },
  async deleteUser({ id }) {
    await api(`/admin/users/${id}`, { method: 'DELETE' });
    toast('Medlemmen är borttagen');
  },
  async invite({ id, name, send }) {
    const wantedEmail = send === '1';
    const r = await api(`/admin/users/${id}/invite`, { method: 'POST', body: { send: wantedEmail } });
    lastInvite = { name, url: r.inviteUrl, emailed: r.emailed, wantedEmail, email: r.email, hours: r.hours };
    if (r.emailed) toast(`Mejl skickat till ${r.email}`);
    window.scrollTo(0, 0);
  },
  async enqueue({ id }) {
    await api('/admin/queue', { method: 'POST', body: { user_id: Number(id) } });
    toast('Tillagd i kön');
  },
  async dequeue({ id }) {
    await api(`/admin/queue/${id}`, { method: 'DELETE' });
    toast('Borttagen ur kön');
  },
  async moveQueue({ id, dir }) {
    await api(`/admin/queue/${id}/move`, { method: 'POST', body: { dir } });
  },
  async shareInvite() {
    const text = `Hej ${lastInvite.name}! Här är din länk till parkeringsappen för Brf Strandudden: ${lastInvite.url}`;
    if (navigator.share) {
      await navigator.share({ title: 'Parkering Strandudden', text }).catch(() => {});
    } else {
      await navigator.clipboard.writeText(lastInvite.url);
      toast('Länken är kopierad');
    }
    return false;
  },
  closeInvite() {
    lastInvite = null;
  },
};

// Efter en lyckad åtgärd ritas vyn om, om inte hanteraren returnerar false.
root.addEventListener('submit', async (e) => {
  const form = e.target.closest('form[data-form]');
  if (!form) return;
  e.preventDefault();
  const btn = form.querySelector('[type=submit]');
  if (btn) btn.disabled = true;
  try {
    const result = await forms[form.dataset.form](Object.fromEntries(new FormData(form)), form);
    if (result !== false) await route();
  } catch (err) {
    if (err.status !== 401 || form.dataset.form === 'login') toast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
});

root.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-action]');
  if (!el) return;
  e.preventDefault();
  if (el.dataset.confirm && !confirm(el.dataset.confirm)) return;
  el.disabled = true;
  try {
    const result = await actions[el.dataset.action](el.dataset, el);
    if (result !== false) await route();
  } catch (err) {
    if (err.status !== 401) toast(err.message, 'error');
  } finally {
    el.disabled = false;
  }
});

// Visningsinställningar: tillämpa direkt, spara på kontot
root.addEventListener('change', async (e) => {
  if (!e.target.matches('input[data-pref]')) return;
  const previous = { ...prefs };
  const change = { [e.target.name]: e.target.value };
  applyPrefs(change);
  try {
    await api('/me/prefs', { method: 'PUT', body: change });
    toast('Sparat');
  } catch (err) {
    applyPrefs(previous);
    const old = root.querySelector(`input[data-pref][name="${e.target.name}"][value="${previous[e.target.name]}"]`);
    if (old) old.checked = true;
    toast(err.message, 'error');
  }
});

// Håll "Till" efter "Från" när användaren ändrar starttiden
root.addEventListener('change', (e) => {
  if (!['start_date', 'start_hour'].includes(e.target.name)) return;
  const f = e.target.form?.elements;
  if (!f?.end_date || !f.start_date.value) return;
  f.end_date.min = f.start_date.value;
  const start = `${f.start_date.value}T${f.start_hour.value}:00`;
  const end = `${f.end_date.value}T${f.end_hour.value}:00`;
  if (end <= start) {
    let next = addHours(start, 1);
    if (f.end_date.max && next.slice(0, 10) > f.end_date.max) next = start;
    f.end_date.value = next.slice(0, 10);
    f.end_hour.value = next.slice(11, 13);
  }
});

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

const routes = [
  [/^#\/login$/, viewLogin, { auth: false }],
  [/^#\/setup$/, viewSetup, { auth: false }],
  [/^#\/glomt$/, viewForgot, { auth: false }],
  [/^#\/invite\/(.+)$/, viewInvite, { auth: false }],
  [/^#\/?$/, viewHome, {}],
  [/^#\/lediga$/, viewAvailable, {}],
  [/^#\/profil$/, viewProfile, {}],
  [/^#\/admin\/platser$/, viewAdminSpots, { admin: true }],
  [/^#\/admin\/medlemmar$/, viewAdminUsers, { admin: true }],
  [/^#\/admin\/ko$/, viewAdminQueue, { admin: true }],
  [/^#\/admin\/logg$/, viewAdminLog, { admin: true }],
];

let routing = 0;
async function route() {
  const hash = location.hash || '#/';
  const match = routes.find(([re]) => re.test(hash));
  if (!match) return go('#/');
  const [re, view, opts] = match;
  const ticket = ++routing;
  try {
    if (opts.auth !== false) {
      me = await api('/me');
      const { textSize, theme, density } = me.user;
      if (textSize !== prefs.textSize || theme !== prefs.theme || density !== prefs.density) {
        applyPrefs({ textSize, theme, density });
      }
      if (opts.admin && me.user.role !== 'admin') return go('#/');
    }
    const html = await view(...hash.match(re).slice(1).map(decodeURIComponent));
    if (ticket !== routing || typeof html !== 'string') return;
    // Behåll öppna <details> och scroll vid omritning av samma vy
    const open = [...root.querySelectorAll('details[open]')].map((d) => d.querySelector('input[type=hidden]')?.value ?? d.querySelector('summary')?.textContent);
    const sameView = root.dataset.view === hash;
    const scroll = window.scrollY;
    root.innerHTML = html;
    root.dataset.view = hash;
    if (sameView) {
      root.querySelectorAll('details').forEach((d) => {
        const key = d.querySelector('input[type=hidden]')?.value ?? d.querySelector('summary')?.textContent;
        if (open.includes(key) && !d.querySelector('form[data-form="offer"], form[data-form="book"], form[data-form="addUser"]')) d.open = true;
      });
      window.scrollTo(0, scroll);
    } else {
      window.scrollTo(0, 0);
      // Låt skärmläsare veta att sidan bytts: fokus till sidans rubrik
      const h1 = root.querySelector('h1');
      if (h1 && root.dataset.navigated) {
        h1.setAttribute('tabindex', '-1');
        h1.focus({ preventScroll: true });
      }
      root.dataset.navigated = '1';
    }
    document.title = `${root.querySelector('h1')?.textContent?.trim() || 'Parkering'} · Parkering Strandudden`;
  } catch (err) {
    if (err.status === 401) return;
    root.innerHTML = `<main class="auth"><div class="card" role="alert"><p>${esc(err.message)}</p><button class="btn block" data-action="reload">Försök igen</button></div></main>`;
  }
}

window.addEventListener('hashchange', route);
route();
