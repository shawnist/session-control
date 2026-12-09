// A MIDI clip's notes are empty until `await clip.midi.ready()`: the SDK loads them on demand, and
// its own transaction example reads `clip.midi.notes.items` without that call. A script that
// deletes "the old notes" from the unloaded list deletes nothing and writes its new part on top of
// the old one, with no error anywhere. Through the connector, the note mutations load the list
// first, and an empty note list handed to them by a caller that never loaded it is refused with
// the reason, instead of being a silent no-op. Note ids that match nothing get the likely cause.

import { Luna } from '../../sdk.js';

const GUARDED = Symbol.for('ua-studio.guardMidi');
const READIED = Symbol.for('ua-studio.midiReadied');
const emptyHint = (method, held) => `${method} got no notes while this clip holds ${held}: clip.midi.notes is empty until \`await clip.midi.ready()\`; read the list after that (or use the clear-notes / write-notes steps, which do)`;
const IDS_HINT = ' (note ids must come from this clip\'s midi.notes after ready(); a context.midi snapshot or another clip\'s notes do not match)';

/** Guard the SDK's MidiClip once: ready() before note mutations, and no silent empty deletes. */
export function guardMidi(L = Luna) {
  const proto = L?.MidiClip?.prototype;
  if (!proto || proto[GUARDED]) return false;
  const ready = proto.ready;
  proto.ready = function readied() { this[READIED] = true; return ready.call(this); };
  for (const method of ['deleteNotes', 'setMuted', 'setVelocities']) {
    const original = proto[method];
    if (typeof original !== 'function') continue;
    proto[method] = async function guarded(notes, ...rest) {
      const loadedByCaller = this[READIED] === true;
      await ready.call(this);
      const given = Array.isArray(notes) ? notes.length : 0;
      const held = this.notes?.items?.length ?? 0;
      if (!given && held && !loadedByCaller) throw Object.assign(new Error(emptyHint(method, held)), { code: 'notes_not_loaded' });
      try { return await original.call(this, notes, ...rest); } catch (e) {
        if (/no such note in this clip/.test(e?.message ?? '')) e.message += IDS_HINT;
        throw e;
      }
    };
  }
  proto[GUARDED] = true;
  return true;
}
