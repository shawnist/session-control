// Plug-in lanes store normalized positions. Resolve display targets using the engine's
// read-only formatter, before any lane replacement; never move a control to learn its taper.
import { parseDisplay, toleranceAgainst } from '../../devices/display.js';
import { requireCondition } from './errors.js';

export { mapDisplayValues as displayAutomationMapping } from '../../devices/display-mapping.js';
import { mapDisplayValues as displayAutomationMapping } from '../../devices/display-mapping.js';

export async function writeParameterAutomation({ control, channel, points, tickAtBar, format, assertActive }) {
  requireCondition(control.controlType.value === 'parameter' && control.automatable.value === true,
    'unsupported', 'This control is not an automatable plug-in parameter');
  const uid = control.uid.value;
  requireCondition(uid, 'unknown_control', 'Parameter identity is unavailable');
  const ticks = points.map((point) => tickAtBar(point.bar));
  requireCondition(ticks.every((tick, i) => Number.isSafeInteger(tick) && (!i || tick > ticks[i - 1])),
    'invalid_position', 'Automation points must have increasing valid bar positions');
  const mapping = await displayAutomationMapping(format, points.map((point) => point.value), `${control.name.value ?? ''} ${control.path}`);
  // Re-query each selected position to catch formatter changes during discovery.
  for (const point of mapping) {
    const fresh = parseDisplay(await format(point.normalized));
    const wanted = parseDisplay(point.requested);
    const previous = parseDisplay(point.display);
    requireCondition(fresh && fresh.unit.toLowerCase() === previous.unit.toLowerCase() && Number.isFinite(fresh.value)
      && Math.abs(fresh.value - wanted.value) <= toleranceAgainst(wanted, fresh.decimals),
    'stale_control', 'Control display mapping changed during discovery; no automation was changed');
  }
  await assertActive();
  await control.reload({ flatvalue: true, children: false, commands: false });
  requireCondition(control.uid.value === uid && control.controlType.value === 'parameter' && control.automatable.value === true,
    'stale_control', 'Parameter identity changed while resolving automation; no automation was changed');
  const lane = control.automation;
  const wanted = mapping.map((point, i) => ({ tick: ticks[i], value: point.normalized }));
  await lane.insert(wanted, { startTick: ticks[0], stopTick: ticks.at(-1) });
  await lane.load();
  requireCondition(wanted.every((point) => lane.breakpoints.some((b) => b.tick === point.tick && Math.abs(b.value - point.value) <= 1e-5)),
    'unverified_write', 'Parameter automation storage did not read back; inspect the lane before retrying');
  await channel.reload({ flatvalue: true, children: false, commands: false });
  let mode = channel.automationMode.value;
  if (!mode || mode === 'off') {
    await channel.setAutomationMode('read');
    await channel.reload({ flatvalue: true, children: false, commands: false });
    mode = channel.automationMode.value;
    requireCondition(mode === 'read', 'unverified_write', 'Breakpoints are stored but channel automation did not enter Read');
  }
  return {
    status: 'applied', channel: channel.name.value, control: control.name.value,
    points: mapping.map((point, i) => ({ bar: points[i].bar, tick: ticks[i], ...point })),
    automationMode: mode, verification: 'lane_storage_readback', mappingVerification: 'read_only_engine_formatter', playbackVerified: false,
  };
}
