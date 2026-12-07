// Allow-list validation for request bodies and query strings.
// Unknown fields are rejected, so the client cannot slip in fields such as role, pharmacy_id or received_at.

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

const isRealDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/**
 * spec: { field: { type: 'string'|'int'|'date'|'bool'|'array', required, min, max, pattern, oneOf, label } }
 */
export function validate(input, spec) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw new ValidationError('Invalid request.');
  for (const k of Object.keys(input)) {
    if (!Object.hasOwn(spec, k)) throw new ValidationError('Invalid request.');
  }
  const out = {};
  for (const [k, rule] of Object.entries(spec)) {
    const label = rule.label ?? k;
    let v = input[k];
    if (v === undefined || v === null || v === '') {
      if (rule.required) throw new ValidationError(`${label} is required.`);
      out[k] = null;
      continue;
    }
    switch (rule.type) {
      case 'string':
        if (typeof v !== 'string') throw new ValidationError(`${label} is not valid.`);
        v = v.trim().replace(/[\u0000-\u001f\u007f]/g, '');
        if (rule.min && v.length < rule.min) throw new ValidationError(`${label} is too short.`);
        if (v.length > (rule.max ?? 200)) throw new ValidationError(`${label} is too long.`);
        if (rule.pattern && !rule.pattern.test(v)) throw new ValidationError(`${label} is not valid.`);
        if (rule.oneOf && !rule.oneOf.includes(v)) throw new ValidationError(`${label} is not valid.`);
        if (rule.required && !v) throw new ValidationError(`${label} is required.`);
        break;
      case 'int': {
        const n = typeof v === 'string' && /^-?\d+$/.test(v) ? Number(v) : v;
        if (!Number.isInteger(n)) throw new ValidationError(`${label} is not valid.`);
        if ((rule.min != null && n < rule.min) || (rule.max != null && n > rule.max)) throw new ValidationError(`${label} is out of range.`);
        v = n;
        break;
      }
      case 'date':
        if (typeof v !== 'string' || !isRealDate(v)) throw new ValidationError(`${label} is not a valid date.`);
        break;
      case 'bool':
        if (typeof v !== 'boolean') throw new ValidationError(`${label} is not valid.`);
        break;
      case 'array':
        if (!Array.isArray(v) || v.length > (rule.max ?? 50)) throw new ValidationError(`${label} is not valid.`);
        break;
      default:
        throw new Error('unknown rule type');
    }
    out[k] = v;
  }
  return out;
}

export const REF_PATTERN = /^[A-Z0-9]{6}$/;
export const isRealIsoDate = isRealDate;
