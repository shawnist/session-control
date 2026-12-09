// Console aliases expose the same processor at an insert position; they are not another instance.
// Keep their readable path and engine identity, while making that distinction explicit to callers.
export const effectLabel = (effect) => `${effect.name}${effect.plugin === 'alias.console' ? ' (console alias)' : ''}`;

export function effectSummary(effect) {
  return {
    path: effect.path,
    plugin: effectLabel(effect),
    ...(effect.slot === 'instrument' ? { slot: 'instrument' } : {}),
    ...(effect.bypassed === true ? { bypassed: true } : {}),
    ...(effect.plugin === 'alias.console' ? { pluginId: effect.plugin, slot: effect.slot, aliasOf: 'console' } : {}),
  };
}
