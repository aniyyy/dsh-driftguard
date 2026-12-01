/**
 * Tiny dependency-free validators used by this bundle.
 *
 * The bundle is installed as a symlink into the DSH profile. Node resolves
 * symlinks to their real path, so bare imports (`zod`, `@deepseek-ai/schemastery`)
 * cannot be found from the workspace source directory. Keeping the runtime
 * dependency-free avoids that entire class of failure.
 *
 * Two shapes are needed:
 *   - Config: StandardSchemaV1-compatible (`~standard.validate`) so Cordis can
 *     validate plugin config;
 *   - stateSchema: Zod-compatible `.parse(value)` for session projections.
 */

/** Apply defaults and the light type checks this plugin needs. */
function normalize(shape, raw) {
  const input = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  const out = {}
  for (const [key, spec] of Object.entries(shape)) {
    let value = Object.hasOwn(input, key) ? input[key] : spec.default
    if (spec.type === 'number') {
      value = typeof value === 'number' && Number.isFinite(value) ? value : spec.default
    } else if (spec.type === 'boolean') {
      value = typeof value === 'boolean' ? value : spec.default
    } else if (spec.type === 'array') {
      value = Array.isArray(value) ? value : spec.default
    } else if (spec.type === 'string') {
      value = typeof value === 'string' ? value : spec.default
    }
    out[key] = value
  }
  return out
}

/**
 * Build a StandardSchemaV1 Config validator.
 * @param {Record<string,{type:string,default:any}>} shape
 */
export function configSchema(shape) {
  const validate = (raw) => ({ value: normalize(shape, raw) })
  return {
    '~standard': {
      version: 1,
      vendor: 'agent-optimizer',
      validate,
    },
  }
}

/**
 * Build a minimal Zod-like object schema with `.parse` and `.strict()`.
 * Used only for the projection state schema, which DSH calls `.parse` on.
 * @param {Record<string,{check:(v:any)=>boolean}>} fields
 */
export function objectSchema(fields) {
  const schema = {
    parse(value) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('agent-optimizer: expected an object')
      }
      for (const [key, spec] of Object.entries(fields)) {
        // A field may be a bare predicate or a { check: predicate } wrapper.
        const predicate = typeof spec === 'function' ? spec : spec?.check
        if (typeof predicate !== 'function' || !predicate(value[key])) {
          throw new Error(`agent-optimizer: invalid state field ${key}`)
        }
      }
      return value
    },
    strict() {
      return schema
    },
  }
  return schema
}

export const check = {
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  nonnegative: (v) => typeof v === 'number' && Number.isFinite(v) && v >= 0,
  array: (v) => Array.isArray(v),
  arrayOf: (fn) => (v) => Array.isArray(v) && v.every(fn),
  objectOf: (fn) => (v) => !!v && typeof v === 'object' && !Array.isArray(v) && fn(v),
}
