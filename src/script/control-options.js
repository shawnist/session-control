// Categorical labels (cabinet models, mic choices, etc.) are useful choices, not a numeric
// range. Keep them when they fit; every abbreviated list points to the control's full read.
export function controlOptionsSummary(c, maxBytes = 1024) {
  if (!Array.isArray(c.options) || !c.options.length) return null;
  const labels = c.options.map((o) => String(o).trim());
  const lookup = `read ${c.path}`;
  if (labels.length > 12 && labels.every((s) => /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(s))) {
    const numeric = `options: ${labels[0]} to ${labels.at(-1)}, ${labels.length} steps; all options: ${lookup}`;
    if (Buffer.byteLength(numeric, 'utf8') <= maxBytes) return numeric;
  } else {
    const full = `options: ${labels.map((s) => JSON.stringify(s)).join('/')}`;
    if (Buffer.byteLength(full, 'utf8') <= maxBytes) return full;
  }
  return `${labels.length} options omitted; ${lookup}`;
}
