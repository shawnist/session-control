// LUNA's locate drags both loop marks to the target along with the play start (fact 89), and the
// SDK's transport.seek copies that: "set a loop, then seek to its start" leaves an empty loop and
// play never wraps. Through this connector a seek moves the play start and keeps a drawn loop;
// with no loop drawn (start equals stop) it behaves exactly as the SDK's seek. To clear a loop,
// call looping.set(false) or setLoop(tick, tick). Renders (bounce, export) set the timeline
// selection, which can move the loop too; the steps snapshot the loop first and put it back.

const KEPT = Symbol.for('ua-studio.keepLoopOnSeek');
const LOOP_PROPS = ['loop_start', 'loop_stop', 'looping'];

export async function loopSnapshot(transport) {
  await transport.reread(LOOP_PROPS);
  return { start: transport.loopStart.value, stop: transport.loopStop.value, looping: transport.looping.value };
}

const drawn = (loop) => typeof loop.start === 'number' && typeof loop.stop === 'number' && loop.start !== loop.stop;
const same = (a, b) => a.start === b.start && a.stop === b.stop && a.looping === b.looping;

/**
 * After an operation that may have moved the loop, put a drawn loop back where it was. Returns
 * nothing when the loop did not move; otherwise what moved it to and whether it is back.
 */
export async function restoreLoop(transport, before) {
  if (!before || !drawn(before)) return undefined;
  const after = await loopSnapshot(transport);
  if (same(before, after)) return undefined;
  const moved = `${after.start}..${after.stop}${after.looping === before.looping ? '' : `, looping ${after.looping}`}`;
  try {
    if (after.start !== before.start || after.stop !== before.stop) await transport.setLoop(before.start, before.stop);
    if (transport.looping.value !== before.looping) await transport.looping.set(before.looping);
    const now = await loopSnapshot(transport);
    return same(before, now)
      ? { loopRestored: true, note: `LUNA moved the loop to ${moved} during this step; it is back at ${before.start}..${before.stop}` }
      : { loopRestored: false, note: `LUNA moved the loop to ${moved} during this step and it could not be put back (reads ${now.start}..${now.stop}); inspect the session` };
  } catch (e) {
    return { loopRestored: false, note: `LUNA moved the loop to ${moved} during this step; putting it back failed: ${e?.message ?? e}` };
  }
}

/** Make this transport's seek keep a drawn loop. Idempotent; the SDK object is shared. */
export function keepLoopOnSeek(transport) {
  if (!transport || transport[KEPT] || typeof transport.seek !== 'function' || typeof transport.setPlayStart !== 'function') return transport;
  const original = transport.seek.bind(transport);
  transport.seek = async function seek(to, options = {}) {
    const before = await loopSnapshot(this);
    if (!drawn(before)) return original(to, options);
    await this.setPlayStart(to, options);
    const after = await loopSnapshot(this);
    if (after.start !== before.start || after.stop !== before.stop) await this.setLoop(before.start, before.stop);
  };
  transport[KEPT] = true;
  return transport;
}
