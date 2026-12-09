// Parse and compare the control values displayed by LUNA.
const SCALE = { k: 1e3, K: 1e3, M: 1e6 };
const TIME = { ms: 1e-3, s: 1 };

/**
 * Parse a display or target string into a number in base units.
 * "50.4 %" -> { value: 50.4, unit: '%', decimals: 1 }; "1.2 kHz" -> { value: 1200, unit: 'Hz' };
 * "250 ms" -> { value: 0.25, unit: 's' }; "-inf dB" -> -Infinity. Returns null for text ("Off").
 */
export function parseDisplay(text) {
  if (typeof text === 'number') return Number.isFinite(text) ? { value: text, unit: '', decimals: decimalsOf(String(text)) } : null;
  if (typeof text !== 'string') return null;
  const s = text.trim().replace(/−/g, '-');
  // Pan as LUNA shows it ("L30", "C", "R12") or as people say it ("30% left", "center"):
  // -100 (hard left) .. +100 (hard right), unit "pan".
  if (/^(c|center|centre)$/i.test(s)) return { value: 0, unit: 'pan', decimals: 0 };
  const pan = /^(?:([LR])\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*%?\s*(left|right|l|r))$/i.exec(s);
  if (pan) {
    const side = (pan[1] ?? pan[4]).toLowerCase().startsWith('l') ? -1 : 1;
    const amount = pan[2] ?? pan[3];
    return { value: side * Number(amount), unit: 'pan', decimals: decimalsOf(amount) };
  }
  // Ratios are display values, not raw normalized positions.
  const ratio = /^(\d+(?:\.\d+)?)\s*:\s*1$/.exec(s);
  if (ratio) return { value: Number(ratio[1]), unit: 'ratio', decimals: decimalsOf(ratio[1]) };
  if (/^-\s*(inf|∞)/i.test(s)) return { value: -Infinity, unit: s.replace(/^-\s*(inf(inity)?|∞)\s*/i, ''), decimals: 0 };
  const m = /^([+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?)\s*([kKM])?\s*([A-Za-z%°]*)\s*$/.exec(s);
  if (!m) return null;
  let value = Number(m[1]);
  let unit = m[3] || '';
  let decimals = decimalsOf(m[1]);
  if (m[2]) {
    value *= SCALE[m[2]];
    decimals -= Math.log10(SCALE[m[2]]); // "4.02 k" is precise to 10 Hz: decimals -1
  }
  if (unit in TIME) {
    decimals += unit === 'ms' ? 3 : 0;
    value *= TIME[unit];
    unit = 's';
  }
  return { value, unit, decimals };
}

function decimalsOf(numText) {
  if (/e/i.test(numText)) return 2; // "-5.96e-08" (a centred pan): treat as plain hundredths
  const i = numText.indexOf('.');
  return i < 0 ? 0 : numText.length - i - 1;
}

/** Find a target among a control's option strings, case- and space-insensitively. */
export function matchOption(options, target) {
  if (!Array.isArray(options) || typeof target !== 'string') return -1;
  const norm = (x) => String(x).toLowerCase().replace(/\s+/g, ' ').trim();
  const t = norm(target);
  const exact = options.findIndex((o) => norm(o) === t);
  if (exact >= 0) return exact;
  const prefix = options.map((o, i) => [norm(o), i]).filter(([o]) => o.startsWith(t));
  return prefix.length === 1 ? prefix[0][1] : -1;
}

/**
 * Home in on a display target by writing normalized positions and reading the display back.
 * `read()` resolves to { normalized, value } (value: parsed display number, may be non-finite
 * or null); `write(n)` writes a normalized position. Assumes the display is monotonic in the
 * position (true of every knob and fader seen so far) but not linear. Never probes the ends of
 * the range blindly: it starts from the current position and steps toward the target.
 *
 * `tolerance` is a number, or a function of a reading (so it can follow the precision the display
 * shows once a finite value is read: a fader starting at "-inf" shows "-3.0" after the first write).
 *
 * Returns { reached, steps, best: { normalized, value }, trail }.
 */
export async function homeIn({ read, write, target, tolerance, maxSteps = 12, firstStep = 0.05 }) {
  const trail = [];
  const start = await read();
  trail.push(start);
  const tol = typeof tolerance === 'function' ? tolerance : () => tolerance;
  const done = (p) => Number.isFinite(p.value) && Math.abs(p.value - target) <= tol(p);
  if (done(start)) return { reached: true, steps: 0, best: start, trail };

  const err = (p) => (Number.isFinite(p.value) ? Math.abs(p.value - target) : Infinity);
  let best = start;
  let lo = null; // highest-value point known to be below the target
  let hi = null; // lowest-value point known to be above the target
  // Direction of the taper, learned from the first two finite readings. Assume rising until then.
  let rising = null;
  const below = (p) => p.value < target;
  const note = (p) => {
    if (!Number.isFinite(p.value) && p.value !== -Infinity) return;
    if (below(p)) { if (!lo || p.value > lo.value) lo = p; } else if (!hi || p.value < hi.value) hi = p;
  };
  note(start);

  let prev = start;
  let step = firstStep;
  for (let i = 0; i < maxSteps; i++) {
    let next;
    if (lo && hi && Number.isFinite(lo.value) && Number.isFinite(hi.value) && hi.value !== lo.value) {
      // Bracketed: interpolate between the bracket, but never closer than 10% of it to an end,
      // so a strongly curved taper still shrinks the bracket every step.
      const f = (target - lo.value) / (hi.value - lo.value);
      const g = Math.min(0.9, Math.max(0.1, f));
      next = lo.normalized + g * (hi.normalized - lo.normalized);
    } else {
      // Not bracketed yet: move toward the target, doubling the step while we are not there.
      const up = rising === false ? !below(prev) : below(prev);
      next = prev.normalized + (up ? step : -step);
      step = Math.min(step * 2, 0.4);
    }
    next = Math.min(1, Math.max(0, next));
    if (rising === null && Math.abs(next - prev.normalized) < 1e-6) {
      // At an endpoint the initial rising guess may point out of range. Sample
      // inward so a descending taper can be learned before declaring it pinned.
      next = prev.normalized <= 0.5 ? Math.min(1, prev.normalized + firstStep) : Math.max(0, prev.normalized - firstStep);
    }
    if (Math.abs(next - prev.normalized) < 1e-6) break; // pinned at an end of the range
    await write(next);
    const p = await read();
    trail.push(p);
    if (rising === null && Number.isFinite(p.value) && Number.isFinite(prev.value) && p.value !== prev.value) {
      rising = (p.value > prev.value) === (p.normalized > prev.normalized);
    }
    note(p);
    if (err(p) < err(best)) best = p;
    if (done(p)) return { reached: true, steps: i + 1, best: p, trail };
    if (lo && hi && Math.abs(hi.normalized - lo.normalized) < 1e-4) break; // a step the display cannot resolve
    prev = p;
  }
  // Leave the control at the closest position we saw, not wherever the search stopped.
  const last = trail[trail.length - 1];
  if (best !== last) {
    await write(best.normalized);
    const p = await read();
    trail.push(p);
    best = p;
  }
  return { reached: done(best), steps: trail.length - 1, best, trail };
}

/** Tolerance implied by how precisely a target is written: "35 %" accepts 34.5..35.5. */
export function toleranceFor(parsedTarget) {
  return 0.5 * 10 ** -parsedTarget.decimals;
}

/**
 * How close a write must land, given how the target was written and what the control shows.
 * At least to a tenth, so "-3" on a fader showing "-3.0" means -3.0 and not -2.8; finer when the
 * request is finer and the display can show it ("3.25" on "3.50"); never finer than the display
 * resolves ("35" on "35 %" is a whole percent). When the display is not numeric yet ("-inf"), the
 * request alone decides until a finite reading arrives.
 */
export function toleranceAgainst(parsedTarget, shownDecimals) {
  if (!Number.isFinite(shownDecimals)) return toleranceFor(parsedTarget);
  return 0.5 * 10 ** -Math.min(shownDecimals, Math.max(parsedTarget.decimals, 1));
}
