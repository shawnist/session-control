// Whether a plug-in is bypassed, from its bypass control, read by what that control means rather
// than by LUNA's slot.in or bypass_control_active_low. Live LUNA 3.1 (2026-12-01, Main Output's
// console slots): the Ampex ATR-102 and API 2500 name "power", report active_low true and read
// 1 "ON" while they process; API summing names "bypass", reports active_low false and reads
// 0 "In". The SDK's `in` read false for all three. So:
//   - a display of In or Out says it outright;
//   - On/Off and numbers are high or low: a power/enable/in control is high when the plug-in is
//     in, a control named for bypass is high when it is bypassed.
//
// `value` is the control's real value (true/false, 0/1) or its normalized value (0..1); `display`
// its string value when known. Returns true (bypassed), false (in) or null when it cannot be told.

export function bypassedFrom(controlName, value, display) {
  if (!controlName) return null;
  const word = typeof display === 'string' ? display.trim().toLowerCase() : '';
  if (word === 'in') return false;
  if (word === 'out' || word === 'bypassed') return true;
  let high;
  if (word === 'on') high = true;
  else if (word === 'off') high = false;
  else if (typeof value === 'boolean') high = value;
  else if (typeof value === 'number' && Number.isFinite(value)) high = value >= 0.5;
  else return null;
  return /bypass/i.test(controlName) ? high : !high;
}
