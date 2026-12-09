// Friendly names and option lists for known LUNA insert plug-ins. Other names and options come from LUNA.
export const PLUGINS = {
  uaudio_cambridge: {
    name: 'Cambridge EQ',
    options: {
      type: [" TYPE I ", " TYPE II ", " TYPE III "],
      lc_type: ["6", "12", "18", "24", "30", "36", "S2", "S3", "S4", "S5", "S6", "B2", "B3", "B4", "B5", "B6", "E6"],
    },
  },
  uaudio_precision_delay_mod_l: {
    name: 'Precision Delay',
    options: {
      mode: ["DUAL DELAY", "XOVR DELAY", "PING PONG", "CHORUS", "FLANGER"],
      lfo: ["SINE 0", "SINE 90", "SINE 180", "TRI 0", "TRI 90", "TRI 180"],
    },
  },
  uaudio_ua_1176se_legacy: { name: '1176SE', options: { ratio: ["4:1", "8:1", "12:1", "20:1", "ALL"] } },
  uaudio_emt_140: { name: 'EMT 140', options: { plate: ["A", "B", "C"] } },

};

export function pluginInfo(pluginId) {
  return (pluginId && PLUGINS[pluginId]) || null;
}

/** Published-list fallback for one control of one plug-in, or null when nothing is known. */
export function tableOptions(pluginId, controlId) {
  return pluginInfo(pluginId)?.options?.[controlId] ?? null;
}

/** "Precision Delay" -> "precision-delay"; "hf_freq" -> "hf-freq". */
export function slugify(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}
