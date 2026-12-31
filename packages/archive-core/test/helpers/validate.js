// Minimal JSON Schema (2020-12 subset) validator for the tests: no dependency.
// Supports the keywords used by schema/connector-protocol-v1.json.
export function validate(schema, value, root = schema, path = '$') {
  const errors = [];
  const err = (m) => errors.push(`${path}: ${m}`);
  if (schema === true || schema === undefined) return errors;
  if (schema === false) return [`${path}: not allowed`];
  if (schema.$ref) {
    const target = schema.$ref.replace(/^#\//, '').split('/').reduce((o, k) => o?.[k], root);
    if (!target) return [`${path}: unresolved ${schema.$ref}`];
    return validate(target, value, root, path);
  }
  const typeOk = (t) => (t === 'integer' ? Number.isInteger(value) : t === 'number' ? typeof value === 'number' : t === 'array' ? Array.isArray(value) : t === 'object' ? value && typeof value === 'object' && !Array.isArray(value) : t === 'null' ? value === null : typeof value === t);
  if (schema.type && !typeOk(schema.type)) return [`${path}: expected ${schema.type}`];
  if ('const' in schema && JSON.stringify(schema.const) !== JSON.stringify(value)) err(`must equal ${JSON.stringify(schema.const)}`);
  if (schema.enum && !schema.enum.some((x) => JSON.stringify(x) === JSON.stringify(value))) err(`must be one of ${JSON.stringify(schema.enum)}`);
  if (typeof value === 'string') {
    if (schema.minLength != null && value.length < schema.minLength) err('too short');
    if (schema.maxLength != null && value.length > schema.maxLength) err('too long');
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) err(`does not match ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (schema.minimum != null && value < schema.minimum) err('below minimum');
    if (schema.maximum != null && value > schema.maximum) err('above maximum');
  }
  if (Array.isArray(value)) {
    if (schema.minItems != null && value.length < schema.minItems) err('too few items');
    if (schema.maxItems != null && value.length > schema.maxItems) err('too many items');
    if (schema.items) value.forEach((v, i) => errors.push(...validate(schema.items, v, root, `${path}[${i}]`)));
  }
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    for (const k of schema.required || []) if (!(k in value)) err(`missing ${k}`);
    const props = schema.properties || {};
    for (const [k, v] of Object.entries(value)) {
      if (props[k]) errors.push(...validate(props[k], v, root, `${path}.${k}`));
      else if (schema.additionalProperties === false) err(`unexpected property ${k}`);
    }
  }
  if (schema.allOf) for (const s of schema.allOf) errors.push(...validate(s, value, root, path));
  if (schema.oneOf) {
    const ok = schema.oneOf.filter((s) => validate(s, value, root, path).length === 0).length;
    if (ok !== 1) err(`must match exactly one of oneOf (matched ${ok})`);
  }
  if (schema.not && validate(schema.not, value, root, path).length === 0) err('matches a forbidden shape');
  if (schema.if && validate(schema.if, value, root, path).length === 0 && schema.then) errors.push(...validate(schema.then, value, root, path));
  return errors;
}
