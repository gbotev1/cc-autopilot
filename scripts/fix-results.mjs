// @ts-check
// Pure validation for the untrusted result returned by a fix worker.

// The one owner of the fix-result shape (status enum, required keys, string-array fields).
// gen-fix-batch.mjs bakes this object into the generated sprint-fix.js fence as
// `const FIX_RESULT = ...` (the schema the worker's structured output is prompted with), right
// beside the embedded validateFixResults, which reads its enum and key sets from this SAME object
// by the name FIX_RESULT. So what the worker is told to return and what its result must pass
// cannot drift. The name is load-bearing: the module-scope const here and the baked fence const
// must both be `FIX_RESULT` for the embedded copy of the validator to bind.
const FIX_RESULT = {
  type: 'object',
  required: ['cardId', 'status', 'summary', 'filesTouched', 'symbols'],
  properties: {
    cardId: { type: 'string' },
    status: { type: 'string', enum: ['fixed', 'blocked', 'wontfix'] },
    summary: { type: 'string' },
    filesTouched: { type: 'array', items: { type: 'string' } },
    symbols: {
      type: 'array',
      items: { type: 'string' },
      description:
        'the NEW selectors/exports/identifiers this card adds, so the manager can grep the tree to confirm the change is WIRED (a green build does not mean a feature renders)',
    },
    needsFiles: {
      type: 'array',
      items: { type: 'string' },
      description: 'files OUTSIDE scope the fix needed; do NOT edit them',
    },
  },
};
export { FIX_RESULT as FIX_RESULT_SCHEMA };

// The schema's status enum is also the runtime owner of the fix-result status vocabulary:
// types.d.ts's FixResult.status union and board.schema.md's result enum are compile-time/doc
// copies of it, and selftest-flow pins both texts to properties.status.enum above so the three
// spellings cannot diverge silently.

/**
 * Require exactly one well-formed result for every card in a dispatched component.
 * gen-fix-batch embeds this function in the workflow runtime; its ONLY free identifier is
 * FIX_RESULT, which the generator bakes into the same fence.
 * @param {{ id?: string }[]} expectedCards
 * @param {unknown} value
 * @returns {FixResult[]}
 */
export function validateFixResults(expectedCards, value) {
  if (!Array.isArray(value))
    throw new Error('cc-autopilot: fix worker result must contain a cards array.');

  const expected = new Set(
    expectedCards.map((card) => {
      if (typeof card.id !== 'string' || card.id === '')
        throw new Error('cc-autopilot: dispatched component contains a card without an id.');
      return card.id;
    }),
  );
  const seen = new Set();
  const statuses = new Set(FIX_RESULT.properties.status.enum);
  const required = new Set(FIX_RESULT.required);
  const stringArrayKeys = Object.entries(FIX_RESULT.properties)
    .filter(([, spec]) => spec.type === 'array')
    .map(([key]) => key);
  /** @param {string} name @param {unknown} field @param {boolean} [optional] */
  const stringArray = (name, field, optional = false) => {
    if (optional && field === undefined) return;
    if (!Array.isArray(field) || field.some((entry) => typeof entry !== 'string' || entry === ''))
      throw new Error(`cc-autopilot: fix result ${name} must be an array of non-empty strings.`);
  };

  for (const [index, item] of value.entries()) {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw new Error(`cc-autopilot: fix result ${index} must be an object.`);
    const result = /** @type {Record<string, unknown>} */ (item);
    const id = result['cardId'];
    if (typeof id !== 'string' || !expected.has(id))
      throw new Error(`cc-autopilot: fix worker returned unknown cardId ${JSON.stringify(id)}.`);
    if (seen.has(id))
      throw new Error(`cc-autopilot: fix worker returned cardId "${id}" more than once.`);
    seen.add(id);
    if (typeof result['status'] !== 'string' || !statuses.has(result['status']))
      throw new Error(
        `cc-autopilot: fix result for ${id} has invalid status ${JSON.stringify(result['status'])}.`,
      );
    if (typeof result['summary'] !== 'string' || result['summary'].trim() === '')
      throw new Error(`cc-autopilot: fix result for ${id} must have a non-empty summary.`);
    for (const key of stringArrayKeys) stringArray(`${id}.${key}`, result[key], !required.has(key));
  }

  const missing = [...expected].filter((id) => !seen.has(id));
  if (missing.length)
    throw new Error(`cc-autopilot: fix worker omitted results for: ${missing.join(', ')}.`);
  return /** @type {FixResult[]} */ (value);
}
