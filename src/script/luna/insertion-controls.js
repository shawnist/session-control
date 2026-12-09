// Reuse the independent slot read already required for insertion verification. No parameter
// range scans, display conversion probes, or extra per-control requests belong in this receipt.
import { parameter } from './adapter.js';
import { requireCondition } from './errors.js';

export function insertionControls(parameters = [], enginePath) {
  return {
    ...(enginePath ? { enginePath } : {}),
    controls: structuredClone(parameters).map((control) => ({ ...control, ...(enginePath ? { enginePath: `${enginePath}/controls/${control.id}` } : {}) })),
    controlValueScales: {
      normalized: '0..1', automation: '0..1',
      display: 'formatted plug-in value', real: 'engine real_value (units or boolean)', native: 'engine value; not the automation scale',
    },
    normalizedRange: { min: 0, max: 1 },
  };
}

/** Bus insertion uses the SDK directly: one collection read gives all live control metadata. */
export async function readInsertionControls(effect) {
  const instanceId = effect.instanceId.value; const pluginId = effect.pluginId.value;
  const raw = await effect.controls.client.raw.get(effect.controls.path, { flatvalue: true, children: true, levels: 2, commands: false });
  const controls = (raw?.children || []).flatMap((node) => {
    const id = node.path?.split('/').filter(Boolean).at(-1);
    const info = id ? parameter({ ...node, properties: node.properties || {} }, id) : undefined;
    return info ? [info] : [];
  });
  await effect.reload({ flatvalue: true, children: false, commands: false });
  requireCondition(effect.pluginId.value === pluginId && effect.instanceId.value === instanceId,
    'stale_plugin', 'Inserted plug-in changed while reading its controls; inspect the session');
  return insertionControls(controls, effect.path);
}
