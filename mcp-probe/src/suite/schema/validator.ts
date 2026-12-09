/**
 * Schema Validator — AJV-based JSON Schema validation.
 *
 * Uses AJV (not Zod) because:
 * - Zod cannot consume arbitrary JSON Schema at runtime
 * - MCP inputSchema/outputSchema are JSON Schema 2020-12 (or draft-07)
 * - AJV supports both dialects
 */
/* eslint-disable @typescript-eslint/no-explicit-any */
import Ajv from 'ajv';
import Ajv2020 from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';

export interface ValidationResult {
  valid: boolean;
  errors: SchemaError[];
}

export interface SchemaError {
  path: string;
  message: string;
  keyword: string;
  params: Record<string, unknown>;
}

const DRAFT_07_RE = /^https?:\/\/json-schema\.org\/draft-07\/schema#?$/;

type Dialect = 'draft-07' | '2020-12';

/**
 * Pick the JSON Schema dialect for a schema. Per MCP 2025-11-25, schemas
 * without an explicit $schema default to 2020-12; draft-07 is used only when
 * the schema declares it.
 */
function detectDialect(schema: unknown): Dialect {
  const declared = schema && typeof schema === 'object'
    ? (schema as Record<string, unknown>).$schema
    : undefined;
  if (typeof declared === 'string' && DRAFT_07_RE.test(declared.trim())) return 'draft-07';
  return '2020-12';
}

/**
 * Build a fresh AJV instance for one compile. A fresh instance per schema
 * avoids "schema with key or id already exists" when different tools reuse
 * the same $id, and keeps one tool's schema from resolving another's $refs.
 */
function createAjv(dialect: Dialect): any {
  // Handle CJS/ESM interop
  const Ctor = dialect === '2020-12'
    ? ((Ajv2020 as any).default ?? Ajv2020)
    : ((Ajv as any).default ?? Ajv);
  const ajv = new Ctor({
    allErrors: true,
    strict: false,
    validateFormats: true,
  });
  const addFmts = (addFormats as any).default ?? addFormats;
  addFmts(ajv);
  return ajv;
}

/**
 * Compile a schema with the AJV build matching its dialect. Throws on an
 * invalid schema, like ajv.compile().
 */
const COMPILE_CACHE_LIMIT = 500;
const compileCache = new Map<string, any>();

function compileSchema(schema: Record<string, unknown>): any {
  let key: string | undefined;
  try {
    key = JSON.stringify(schema);
  } catch {
    // Non-serialisable schema — compile without caching
  }
  if (key !== undefined) {
    const cached = compileCache.get(key);
    if (cached) return cached;
  }
  const validate = compileSchemaUncached(schema);
  if (key !== undefined) {
    if (compileCache.size >= COMPILE_CACHE_LIMIT) {
      compileCache.delete(compileCache.keys().next().value as string);
    }
    compileCache.set(key, validate);
  }
  return validate;
}

function compileSchemaUncached(schema: Record<string, unknown>): any {
  const dialect = detectDialect(schema);
  // The dialect is now chosen, so drop the root $schema before compiling. AJV
  // only knows the exact canonical meta-schema URIs and throws "no schema with
  // key or ref" for any variant (https draft-07, http 2020-12, padded,
  // missing/extra "#") or an unrecognised URI. Unknown URIs are validated
  // against the default 2020-12 dialect.
  if ('$schema' in schema) {
    const { $schema: _ignored, ...rest } = schema;
    return createAjv(dialect).compile(rest);
  }
  return createAjv(dialect).compile(schema);
}

/**
 * Validate data against a JSON Schema.
 */
export function validateAgainstSchema(
  data: unknown,
  schema: Record<string, unknown>,
): ValidationResult {
  try {
    const validate = compileSchema(schema);
    const valid = validate(data);

    if (valid) {
      return { valid: true, errors: [] };
    }

    const errors: SchemaError[] = (validate.errors ?? []).map((err: { instancePath: string; message?: string; keyword: string; params: unknown }) => ({
      path: err.instancePath || '/',
      message: err.message ?? 'Validation failed',
      keyword: err.keyword,
      params: err.params as Record<string, unknown>,
    }));

    return { valid: false, errors };
  } catch (err) {
    return {
      valid: false,
      errors: [
        {
          path: '/',
          message: `Schema compilation error: ${(err as Error).message}`,
          keyword: 'schema_error',
          params: {},
        },
      ],
    };
  }
}

/**
 * Check if a schema itself is valid JSON Schema.
 */
export function isValidJsonSchema(schema: unknown): boolean {
  if (!schema || typeof schema !== 'object') return false;
  try {
    compileSchema(schema as Record<string, unknown>);
    return true;
  } catch {
    return false;
  }
}

/**
 * Extract required and optional properties from a JSON Schema.
 */
export function extractSchemaProperties(schema: Record<string, unknown>): {
  required: string[];
  optional: string[];
  allProperties: Record<string, Record<string, unknown>>;
} {
  const properties = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = (schema.required ?? []) as string[];
  const allKeys = Object.keys(properties);
  const optional = allKeys.filter((k) => !required.includes(k));

  return {
    required,
    optional,
    allProperties: properties,
  };
}
