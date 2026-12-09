// Shared, read-only inversion of the engine's display formatter. No SDK modifications.
//
// A knob's travel may end in a label instead of a number: a high-pass that reads "Off" at minimum, a
// ratio that ends at "Limit", a release that ends at "Auto". Such an end stop is a settable label at
// exactly 0 or 1, and the numbers between the ends are mapped as before. Text anywhere else in the
// travel, or fewer than two numeric samples, is still refused before anything is written.
import { parseDisplay, toleranceAgainst } from './display.js';
import { DeviceError } from './errors.js';

const isNumber = (parsed) => !!parsed && typeof parsed.value === 'number' && !Number.isNaN(parsed.value);
const sameText = (a, b) => String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

export async function mapDisplayValues(format, values, identity = '', { steps, tolerance } = {}) {
  const cache = new Map();
  const requireCondition = (condition, reason, message, mappingFailure) => {
    if (condition) return;
    // Retain only evidence already read. Keep the initial range samples and the latest
    // search samples, including a late refusal, without expanding diagnostics unboundedly.
    const recorded = [...cache.values()];
    const bounded = recorded.length > 8 ? [...recorded.slice(0, 5), ...recorded.slice(-3)] : recorded;
    const samples = bounded.map(({ position, display }) => ({ normalized: position, display: display.slice(0, 96) }));
    throw new DeviceError('invalid', `${reason}: ${message}`, { reason, effect: 'none',
      ...(mappingFailure ? { mappingFailure } : {}), samples,
      ...(recorded.length > 8 || bounded.some(({ display }) => display.length > 96) ? { samplesTruncated: true } : {}),
    });
  };
  requireCondition(Array.isArray(values) && values.length > 0 && values.length <= 32,
    'invalid_value', 'Display mapping takes 1–32 display targets');
  // A target is a number with its units, or (for an end stop) the label the control shows there.
  const wants = values.map((value) => {
    const parsed = value && typeof value === 'object' ? value : parseDisplay(value);
    if (isNumber(parsed)) return parsed;
    requireCondition(typeof value === 'string' && value.trim(), 'unsupported_mapping', `Cannot map display value ${JSON.stringify(value)}; use a numeric display value with its units`);
    return { label: value.trim() };
  });
  requireCondition(steps === undefined || (Number.isInteger(steps) && steps >= 2), 'unsupported_mapping', 'Discrete control has no usable step count; nothing was written');
  const positionAt = (n) => steps ? Math.round(n * (steps - 1)) / (steps - 1) : n;
  const read = async (position) => {
    position = positionAt(position);
    if (cache.has(position)) return cache.get(position);
    let display;
    try { display = await format(position); } catch {
      requireCondition(false, 'unsupported_mapping', 'The control does not provide a read-only display mapping; nothing was written');
    }
    requireCondition(typeof display === 'string', 'unsupported_mapping', 'The control formatter did not return a display; nothing was written');
    const parsed = parseDisplay(display);
    const sample = isNumber(parsed) ? { position, display, ...parsed } : { position, display, text: true };
    cache.set(position, sample);
    return sample;
  };
  const samples = await Promise.all([0, 0.25, 0.5, 0.75, 1].map(read));
  const numeric = samples.filter((s) => !s.text);
  requireCondition(numeric.length >= 2, 'unsupported_mapping', 'The control formatter did not return a numeric display; nothing was written');
  // Labels may only sit at the ends: the numeric samples must be one unbroken stretch of the travel.
  const first = samples.indexOf(numeric[0]); const last = samples.indexOf(numeric.at(-1));
  requireCondition(samples.slice(first, last + 1).every((s) => !s.text), 'unsupported_mapping',
    'The control shows a label in the middle of its travel; nothing was written');
  const unit = numeric.find((sample) => sample.unit)?.unit ?? '';
  requireCondition(numeric.every((sample) => !sample.unit || sample.unit.toLowerCase() === unit.toLowerCase()),
    'unsupported_mapping', 'Control display units change across its range; nothing was written');
  const frequency = /(?:^|[^a-z])freq(?:uency)?(?:$|[^a-z])/i.test(identity)
    && numeric.some((sample) => /[\d.]\s*[kKM]\s*$/.test(sample.display));
  for (const want of wants) {
    if (want.label !== undefined) continue;
    requireCondition(!want.unit || want.unit.toLowerCase() === unit.toLowerCase()
      || (!unit && /^db$/i.test(want.unit))
      || (!unit && frequency && /^hz$/i.test(want.unit)), 'invalid_value',
    `Display target unit ${want.unit} does not match the control display${unit ? ` unit ${unit}` : ''}; nothing was written`);
  }
  requireCondition(!numeric.every((s) => s.value === numeric[0].value), 'unsupported_mapping',
    'The control formatter returned a constant value across sampled positions; this control was not written', 'constant_response');
  const direction = Math.sign(numeric.at(-1).value - numeric[0].value);
  requireCondition(direction !== 0 && numeric.every((s, i) => !i || direction * s.value >= direction * numeric[i - 1].value),
    'unsupported_mapping', 'Control display mapping is not monotonic; this control was not written', 'non_monotonic');
  const leading = first > 0 ? samples[first - 1] : null;                 // the label end below the numbers, if any
  const trailing = last < samples.length - 1 ? samples[last + 1] : null; // the label end above them, if any
  const ends = [samples[0], samples.at(-1)].filter((s) => s.text);
  const rangeText = `${samples[0].display.trim()} to ${samples.at(-1).display.trim()}`;
  const result = [];
  for (const [i, want] of wants.entries()) {
    if (want.label !== undefined) {
      const end = ends.find((s) => sameText(s.display, want.label));
      requireCondition(end, 'unsupported_mapping', `Cannot map display value ${JSON.stringify(values[i])}; use a numeric display value with its units${ends.length ? ` or ${ends.map((s) => JSON.stringify(s.display.trim())).join(' / ')}` : ''}; nothing was written`);
      result.push({ requested: values[i], normalized: end.position, display: end.display });
      continue;
    }
    const met = (p) => !p.text && (p.value === want.value || Math.abs(p.value - want.value) <= (tolerance ?? toleranceAgainst(want, p.decimals)));
    // Where a reading sits relative to the target along the travel: -1 before it, +1 past it.
    const side = (p) => (p.text ? (p.position <= numeric[0].position ? -1 : 1) : p.value === want.value ? 0 : Math.sign(direction * (p.value - want.value)));
    let lo; let hi;
    if (side(numeric[0]) <= 0 && side(numeric.at(-1)) >= 0) { lo = numeric[0]; hi = numeric.at(-1); }
    else if (side(numeric[0]) > 0 && leading) { lo = leading; hi = numeric[0]; }           // between the low label and the first number
    else if (side(numeric.at(-1)) < 0 && trailing) { lo = numeric.at(-1); hi = trailing; } // between the last number and the high label
    else requireCondition(false, 'invalid_value', `Display target ${JSON.stringify(values[i])} is outside ${rangeText}; nothing was written`);
    let best = [lo, hi].find(met) ?? null;
    for (let attempt = 0; attempt < 24 && !best; attempt++) {
      const p = await read((lo.position + hi.position) / 2);
      if (p.position === lo.position || p.position === hi.position) break; // a step the control cannot resolve
      // A label away from the ends, or a number out of order, means the mapping is not what was sampled.
      requireCondition(!p.text || lo.text || hi.text, 'unsupported_mapping', 'Control display mapping changed or is not monotonic; this control was not written', 'non_monotonic');
      if (!p.text) {
        requireCondition((lo.text || direction * p.value >= direction * lo.value) && (hi.text || direction * hi.value >= direction * p.value),
          'unsupported_mapping', 'Control display mapping changed or is not monotonic; this control was not written', 'non_monotonic');
      }
      if (met(p)) { best = p; break; }
      if (side(p) < 0) lo = p; else hi = p;
    }
    requireCondition(best, lo.text || hi.text ? 'invalid_value' : 'unsupported_mapping',
      lo.text || hi.text ? `Display target ${JSON.stringify(values[i])} is outside ${rangeText}; nothing was written`
        : `Could not resolve ${JSON.stringify(values[i])} to display precision; nothing was written`);
    result.push({ requested: values[i], normalized: best.position, display: best.display });
  }
  return result;
}
