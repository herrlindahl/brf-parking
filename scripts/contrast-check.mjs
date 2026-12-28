// Kontrollerar färgkontrasten i alla teman i public/style.css.
// Text: WCAG AAA (7:1). Övrigt UI (ramar, fokus): WCAG 1.4.11 (3:1).
// Kör: npm run test:contrast
import { readFileSync } from 'node:fs';

const css = readFileSync(new URL('../public/style.css', import.meta.url), 'utf8');

function themeTokens(theme) {
  const block = css.match(new RegExp(`\\[data-theme='${theme}'\\]\\s*\\{([^}]*)\\}`))?.[1];
  if (!block) throw new Error(`Hittar inte temat ${theme}`);
  return Object.fromEntries([...block.matchAll(/--([\w-]+):\s*(#[0-9a-f]{6})/gi)].map((m) => [m[1], m[2]]));
}

function luminance(hex) {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

const contrast = (a, b) => {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};

/** Text som ritas på en bakgrund. */
const TEXT_PAIRS = [
  ...['fg', 'muted', 'accent', 'danger', 'ok', 'warn'].flatMap((fg) =>
    ['bg', 'surface', 'surface-2'].map((bg) => [fg, bg]),
  ),
  ['fg', 'accent-soft'],
  ['accent-fg', 'accent'],
  ['danger-fg', 'danger'],
  ['header-fg', 'header-bg'],
  ['tag-acc-fg', 'tag-acc-bg'],
  ['tag-chg-fg', 'tag-chg-bg'],
  ['bg', 'fg'], // toast
];

/** Grafiska objekt: ramar, fokusmarkering, valda alternativ. */
const UI_PAIRS = [
  ['border', 'bg'],
  ['border', 'surface'],
  ['focus', 'bg'],
  ['focus', 'surface'],
  ['accent', 'bg'],
  ['accent', 'accent-soft'],
];

let failures = 0;
for (const theme of ['light', 'dark', 'high_contrast']) {
  const t = themeTokens(theme);
  for (const [pairs, min, kind] of [
    [TEXT_PAIRS, 7, 'text'],
    [UI_PAIRS, 3, 'UI'],
  ]) {
    for (const [a, b] of pairs) {
      if (!t[a] || !t[b]) throw new Error(`${theme}: saknar --${t[a] ? b : a}`);
      const ratio = contrast(t[a], t[b]);
      if (ratio < min) {
        failures++;
        console.log(`✗ ${theme}: ${kind} --${a} på --${b} = ${ratio.toFixed(2)}:1 (krav ${min}:1)`);
      }
    }
  }
}
if (failures) {
  console.log(`\n${failures} kontrastfel`);
  process.exit(1);
}
console.log('✓ Alla färgpar klarar kontrastkraven (text 7:1, UI 3:1) i ljust, mörkt och hög kontrast');
