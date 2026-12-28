// Tillämpar sparade visningsinställningar innan sidan ritas (undviker blink).
// Egen fil i stället för inline-skript, så att CSP kan förbjuda inline-skript.
(function () {
  var p = {};
  try { p = JSON.parse(localStorage.getItem('strandudden.prefs') || '{}'); } catch (e) {}
  var t = p.theme || 'system';
  if (t === 'system') {
    t = matchMedia('(prefers-contrast: more)').matches ? 'high_contrast'
      : matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }
  var r = document.documentElement;
  r.dataset.theme = t;
  r.dataset.textSize = p.textSize || 'normal';
  r.dataset.density = p.density || 'comfortable';
})();
