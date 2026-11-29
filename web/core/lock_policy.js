/**
 * Partial freezing of a queued task.
 *
 * A task that waits in the queue keeps the resolution and the duration it
 * was submitted with. Every other parameter is taken from the canvas when
 * the task is actually dispatched, and the seed is replaced with a fresh
 * one - a fully frozen snapshot would keep the seed of the submission, so
 * every run of the same workflow would produce the same picture.
 *
 * The locked fields are found by name, because a prompt carries no other
 * hint about which input is the resolution and which is the duration.
 */

export const LOCKED_FIELD_NAMES = [
  'width',
  'height',
  'total_frames',
  'frame_rate',
  'fps',
  'duration',
  'frames',
  'num_frames',
  'resolution',
  'megapixels',
  'aspect_ratio',
];

export const SEED_FIELD_NAMES = ['seed', 'noise_seed'];

export const SEED_POLICIES = ['random', 'canvas', 'fixed'];

const LOCKED = new Set(LOCKED_FIELD_NAMES);
const SEEDS = new Set(SEED_FIELD_NAMES);

const has = (object, key) => Object.prototype.hasOwnProperty.call(object, key);

/** Is this input the resolution or the duration? */
export function isLockedField(name) {
  return LOCKED.has(name);
}

/** Is this input a seed? */
export function isSeedField(name) {
  return SEEDS.has(name);
}

/**
 * The values of the resolution and the duration, keyed by node and field.
 */
export function collectLockedFields(prompt) {
  const locked = {};
  if (!prompt || typeof prompt !== 'object') return locked;
  for (const [nodeId, node] of Object.entries(prompt)) {
    const inputs = node && node.inputs;
    if (!inputs || typeof inputs !== 'object') continue;
    for (const [field, value] of Object.entries(inputs)) {
      if (!LOCKED.has(field)) continue;
      locked[nodeId + '.' + field] = value;
    }
  }
  return locked;
}

/** A fresh seed inside the safe integer range ComfyUI uses. */
export function randomSeed() {
  return Math.floor(Math.random() * 9007199254740992);
}

function seedFor(policy, snapshotValue, canvasValue, givenSeed) {
  if (policy === 'fixed') return snapshotValue;
  if (policy === 'canvas') {
    return canvasValue === undefined || canvasValue === null ? snapshotValue : canvasValue;
  }
  if (givenSeed !== null && givenSeed !== undefined) return givenSeed;
  return randomSeed();
}

/**
 * Merge the current canvas into the snapshot.
 *
 * The locked fields keep the value from the submit, the seed follows the
 * seed policy and every other field comes from the canvas. A field that
 * the canvas does not know any more keeps the snapshot value.
 */
export function applyPartialFreeze(snapshotPrompt, currentPrompt, options = {}) {
  const locked = options.locked || {};
  const seedPolicy = options.seedPolicy || 'random';
  const result = {};
  if (!snapshotPrompt || typeof snapshotPrompt !== 'object') return result;
  const current =
    currentPrompt && typeof currentPrompt === 'object' ? currentPrompt : {};

  for (const [nodeId, node] of Object.entries(snapshotPrompt)) {
    const inputs = (node && node.inputs) || {};
    const currentInputs = (current[nodeId] && current[nodeId].inputs) || {};
    const nextInputs = {};
    for (const [field, value] of Object.entries(inputs)) {
      const key = nodeId + '.' + field;
      if (has(locked, key)) {
        nextInputs[field] = value;
        continue;
      }
      if (isSeedField(field)) {
        nextInputs[field] = seedFor(seedPolicy, value, currentInputs[field], options.seed);
        continue;
      }
      nextInputs[field] = has(currentInputs, field) ? currentInputs[field] : value;
    }
    result[nodeId] = Object.assign({}, node, { inputs: nextInputs });
  }
  return result;
}
