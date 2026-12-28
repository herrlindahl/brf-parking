// E-post via Resend (https://resend.com). Utan RESEND_API_KEY (lokal utveckling)
// skickas inget: mejlet skrivs i stället ut i loggen.

export type MailEnv = { RESEND_API_KEY?: string; MAIL_FROM?: string };

export type Mail = {
  to: string;
  subject: string;
  /** Rubrik överst i mejlet. */
  heading: string;
  /** Stycken i brödtexten (oformaterad text, escapas). */
  paragraphs: string[];
  /** Rader med fakta, t.ex. [['Plats', '12'], ['Datum', '1–3 jan']]. */
  facts?: [string, string][];
  /** Knapp med länk. */
  action?: { label: string; url: string };
  /** Liten text längst ner. */
  footer?: string;
  replyTo?: string;
};

const DEFAULT_FROM = 'Parkering Strandudden <parkering@strandudden.app>';

const esc = (s: string) =>
  s.replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[ch]!);

function renderHtml(m: Mail): string {
  const facts = m.facts?.length
    ? `<table role="presentation" style="border-collapse:collapse;margin:16px 0;width:100%">${m.facts
        .map(
          ([k, v]) =>
            `<tr><td style="padding:6px 12px 6px 0;color:#3a4a50;white-space:nowrap;vertical-align:top">${esc(k)}</td><td style="padding:6px 0;font-weight:600;color:#111d21">${esc(v)}</td></tr>`,
        )
        .join('')}</table>`
    : '';
  const action = m.action
    ? `<p style="margin:24px 0"><a href="${esc(m.action.url)}" style="display:inline-block;background:#0b3f4c;color:#ffffff;text-decoration:none;font-weight:600;padding:12px 20px;border-radius:10px">${esc(m.action.label)}</a></p>
       <p style="font-size:14px;color:#3a4a50">Fungerar inte knappen? Kopiera länken:<br><a href="${esc(m.action.url)}" style="color:#0b3f4c;word-break:break-all">${esc(m.action.url)}</a></p>`
    : '';
  return `<!DOCTYPE html><html lang="sv"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"></head>
<body style="margin:0;background:#f3f5f6;font-family:system-ui,-apple-system,'Segoe UI',Roboto,Helvetica,Arial,sans-serif;font-size:16px;line-height:1.5;color:#111d21">
  <div style="max-width:560px;margin:0 auto;padding:24px 16px">
    <div style="background:#0b3f4c;color:#ffffff;padding:14px 20px;border-radius:14px 14px 0 0;font-weight:700">Parkering · Brf Strandudden</div>
    <div style="background:#ffffff;border:1px solid #6b7a80;border-top:0;border-radius:0 0 14px 14px;padding:20px">
      <h1 style="font-size:22px;line-height:1.3;margin:0 0 12px">${esc(m.heading)}</h1>
      ${m.paragraphs.map((p) => `<p style="margin:0 0 12px">${esc(p)}</p>`).join('')}
      ${facts}
      ${action}
    </div>
    <p style="font-size:13px;color:#3a4a50;margin:16px 4px">${esc(m.footer ?? 'Det här mejlet skickades automatiskt från föreningens parkeringsapp.')}</p>
  </div>
</body></html>`;
}

function renderText(m: Mail): string {
  return [
    m.heading,
    '',
    ...m.paragraphs.flatMap((p) => [p, '']),
    ...(m.facts?.map(([k, v]) => `${k}: ${v}`) ?? []),
    ...(m.facts?.length ? [''] : []),
    ...(m.action ? [`${m.action.label}: ${m.action.url}`, ''] : []),
    '--',
    m.footer ?? 'Det här mejlet skickades automatiskt från föreningens parkeringsapp.',
  ].join('\n');
}

/** Skickar ett mejl. Returnerar true om Resend tog emot det. Kastar aldrig. */
export async function sendMail(env: MailEnv, m: Mail): Promise<boolean> {
  if (!env.RESEND_API_KEY) {
    console.log(`[e-post ej skickad – RESEND_API_KEY saknas] Till: ${m.to} · ${m.subject}\n${renderText(m)}`);
    return false;
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { Authorization: `Bearer ${env.RESEND_API_KEY}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        from: env.MAIL_FROM || DEFAULT_FROM,
        to: [m.to],
        subject: m.subject,
        html: renderHtml(m),
        text: renderText(m),
        ...(m.replyTo ? { reply_to: m.replyTo } : {}),
      }),
    });
    if (!res.ok) {
      console.error(`Resend svarade ${res.status} för "${m.subject}": ${await res.text()}`);
      return false;
    }
    return true;
  } catch (e) {
    console.error('Kunde inte skicka e-post', e);
    return false;
  }
}

/**
 * Period i svensk lokal tid ("YYYY-MM-DDTHH:00", slut exklusiv), t.ex.
 * "tis 29 dec 08:00–18:00" eller "tis 29 dec 08:00 – tors 31 dec 18:00".
 */
export function fmtRange(a: string, b: string): string {
  const day = (t: string) =>
    new Date(`${t.slice(0, 10)}T12:00:00Z`)
      .toLocaleDateString('sv-SE', { weekday: 'short', day: 'numeric', month: 'short', timeZone: 'UTC' })
      .replace(/\./g, '');
  const time = (t: string) => t.slice(11, 16);
  return a.slice(0, 10) === b.slice(0, 10)
    ? `${day(a)} ${time(a)}–${time(b)}`
    : `${day(a)} ${time(a)} – ${day(b)} ${time(b)}`;
}
