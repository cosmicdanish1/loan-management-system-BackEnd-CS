import 'reflect-metadata';
import { INestApplication } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { getMetadataStorage } from 'class-validator';
import { OpenAPIObject } from '@nestjs/swagger';

/**
 * Fills the gaps Swagger leaves when a DTO has class-validator decorators but no @ApiProperty,
 * or when a handler reads an untyped @Body() / @Query():
 *   - query parameters of GET/DELETE routes
 *   - request bodies of POST/PUT/PATCH/DELETE routes
 *
 * It only ADDS documentation to operations that have none; it never changes routes, validation or behaviour.
 * Used by scripts/generate-openapi.ts and main.ts, so the live docs and the exported files stay identical.
 */

const ROUTE_ARGS = '__routeArguments__';
const BODY = 3;
const QUERY = 4;
const INFERRED = 'Inferred from controller code (no DTO declares it); type and required are not enforced.';

type Prop = { name: string; required: boolean; schema: Record<string, any> };

function schemaFromType(t: any): Record<string, any> {
  if (t === Number) return { type: 'number' };
  if (t === Boolean) return { type: 'boolean' };
  if (t === Date) return { type: 'string', format: 'date-time' };
  if (t === Array) return { type: 'array', items: {} };
  return { type: 'string' };
}

/** Reads property names, requiredness, type and allowed values from class-validator metadata. */
function propsOf(cls: any): Prop[] {
  if (!cls || typeof cls !== 'function' || [Object, String, Number, Boolean, Array, Date].includes(cls)) return [];
  const metas = getMetadataStorage().getTargetValidationMetadatas(cls, '', false, false) as any[];
  const byName = new Map<string, any[]>();
  for (const m of metas) {
    if (!byName.has(m.propertyName)) byName.set(m.propertyName, []);
    byName.get(m.propertyName)!.push(m);
  }
  const out: Prop[] = [];
  for (const [name, list] of byName) {
    const optional = list.some((m) => m.type === 'conditionalValidation');
    let schema = schemaFromType(Reflect.getMetadata('design:type', cls.prototype, name));
    for (const m of list) {
      const n = String(m.name || '');
      if (/isInt$/i.test(n)) schema = { type: 'integer' };
      else if (/isNumber|isDecimal|isPositive|isNegative/i.test(n) && schema.type !== 'integer') schema = { type: 'number' };
      else if (/isBoolean/i.test(n)) schema = { type: 'boolean' };
      else if (/isDateString|isISO8601/i.test(n)) schema = { type: 'string', format: 'date' };
      else if (/isArray/i.test(n)) schema = { type: 'array', items: {} };
      else if (/isEmail/i.test(n)) schema = { type: 'string', format: 'email' };
      if (/^isIn$/i.test(n) && Array.isArray(m.constraints?.[0])) schema = { ...schema, enum: m.constraints[0] };
      if (/^isEnum$/i.test(n) && m.constraints?.[0] && typeof m.constraints[0] === 'object') {
        schema = { ...schema, enum: Object.values(m.constraints[0]).filter((v) => typeof v === 'string' || typeof v === 'number') };
      }
    }
    out.push({ name, required: !optional, schema });
  }
  return out;
}

/** Parameter names of a handler, read from its compiled source: method(body, req) -> ['body', 'req']. */
function paramNames(fn: Function): string[] {
  const src = Function.prototype.toString.call(fn);
  const m = src.match(/^[^(]*\(([^)]*)\)/);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((x) => x.replace(/=.*$/, '').replace(/[:?].*$/, '').trim().replace(/^\.\.\./, ''))
    .filter(Boolean);
}

/** Field names a handler reads from an untyped argument (body.x, body?.x, const { a, b } = body). */
function inferFields(fn: Function, name: string): string[] {
  const src = Function.prototype.toString.call(fn);
  const out = new Set<string>();
  const dot = new RegExp('\\b' + name + '\\??\\.([A-Za-z_][A-Za-z0-9_]*)', 'g');
  for (const m of src.matchAll(dot)) out.add(m[1]);
  const destructure = new RegExp('\\{([^{}]*)\\}\\s*=\\s*' + name + '\\b', 'g');
  for (const m of src.matchAll(destructure)) {
    for (const part of m[1].split(',')) {
      const n = part.split(':')[0].replace(/=.*$/, '').trim();
      if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(n)) out.add(n);
    }
  }
  const skip = new Set(['length', 'map', 'filter', 'forEach', 'push', 'toString', 'hasOwnProperty', 'trim', 'toLowerCase', 'toUpperCase', 'includes', 'slice', 'join', 'keys', 'values']);
  return [...out].filter((x) => !skip.has(x));
}

/** Behaviour found by the 2026-12 API test sweep that the code alone does not make obvious. Appended to the operation description. */
const NOTES: Record<string, string> = {
  'post /transactions/reverse/{voucherNo}': 'Reverses a posted voucher. The body must carry a reason of 5 to 500 characters; it is saved in the reversal audit (ES-762).',
  'post /admin/financial-year/pl-year-end-process': 'Closes the current financial year; it takes no year code and can run once per year. It has no confirmation step yet (ES-771).',
  'post /admin/financial-year/transfer-entries': 'Archives head and member balances for the year. Needs a year code; an empty body is not rejected yet (ES-771).',
  'post /utilities/financial-year/transfer-entries': 'Needs a financial year code; an empty body currently returns 500 (ES-771).',
  'get /utilities/balance/account/{accountType}/{accountId}': "Only accountType 'loan' is supported; other values return 400.",
  'get /member-status/list': 'category must be one of: ready, retired-rd, upcoming.',
  'get /dividend/calculation/preview': 'The dividend rate is fixed at 10% in Business Rules; any other dividendRate returns 400.',
  'get /utilities/search/global': 'Searches members (member_master), loans (loan_master) and transactions (ledger). Deposits are not searched while FD is on hold (ES-760).',
  'get /utilities/search/transactions': 'Searches the ledger by query (member or voucher number, or text in voucher/narration), memberNumber, amount range and date range (ES-760).',
  'get /utilities/health/diagnostics': 'Heavy call (about 6 s); can stall the server under parallel use (ES-773). Do not poll.',
  'get /utilities/health/status': 'Heavy call (about 5 s); can stall the server under parallel use (ES-773). Do not poll.',
  'get /utilities/data-consistency/check': 'Heavy call (about 5 s); can stall the server under parallel use (ES-773). Do not poll.',
  'post /loans/loan-application': 'The application date is not validated yet: a future or non-date value is accepted (ES-768).',
  'post /utilities/balance-transfer': 'The transfer date is not validated yet: a non-date value is accepted and the transfer posts (ES-768).',
  'post /admin/day-end/date-policy/lock': 'Runs with an empty body (ES-772).',
  'post /report-head-order/reset': 'Resets the report head order; runs with an empty body (ES-772).',
};

export function enrichOpenApiDocument(app: INestApplication, document: OpenAPIObject): { queryAdded: number; bodyAdded: number } {
  const handlers = new Map<string, { ctrl: any; method: string }>();
  const container = app.get(ModulesContainer);
  for (const mod of container.values()) {
    for (const wrapper of mod.controllers.values()) {
      const ctrl = wrapper.metatype as any;
      if (!ctrl?.prototype) continue;
      for (const method of Object.getOwnPropertyNames(ctrl.prototype)) {
        if (method !== 'constructor') handlers.set(`${ctrl.name}_${method}`, { ctrl, method });
      }
    }
  }

  let queryAdded = 0;
  let bodyAdded = 0;
  for (const methods of Object.values(document.paths)) {
    for (const [verb, op] of Object.entries(methods as Record<string, any>)) {
      if (!op || typeof op !== 'object' || !op.operationId) continue;
      const h = handlers.get(op.operationId);
      if (!h) continue;
      const fn = (h.ctrl.prototype as any)[h.method] as Function;
      const args = Reflect.getMetadata(ROUTE_ARGS, h.ctrl, h.method) || {};
      const paramTypes: any[] = Reflect.getMetadata('design:paramtypes', h.ctrl.prototype, h.method) || [];

      // ---- query parameters
      if (!(op.parameters || []).some((p: any) => p.in === 'query')) {
        const added: any[] = [];
        for (const [key, val] of Object.entries<any>(args)) {
          if (!key.startsWith(QUERY + ':')) continue;
          if (val.data) {
            added.push({ name: val.data, in: 'query', required: false, schema: { type: 'string' } });
            continue;
          }
          const typed = propsOf(paramTypes[val.index]);
          if (typed.length) {
            for (const p of typed) added.push({ name: p.name, in: 'query', required: p.required, schema: p.schema });
          } else {
            const nm = paramNames(fn)[val.index];
            for (const f of nm ? inferFields(fn, nm) : []) {
              added.push({ name: f, in: 'query', required: false, description: INFERRED, schema: { type: 'string' } });
            }
          }
        }
        if (added.length) {
          op.parameters = [...(op.parameters || []), ...added];
          queryAdded++;
        }
        else if (Object.keys(args).some((k) => k.startsWith(QUERY + ':'))) {
          op.description = `${op.description || ''}\n\nQuery parameters: this route reads a free-form query object; the field names are read by the service and are not declared by a DTO.`.trim();
        }
      }

      // ---- request body
      if (!op.requestBody && ['post', 'put', 'patch', 'delete'].includes(verb)) {
        const properties: Record<string, any> = {};
        const required: string[] = [];
        let found = false;
        for (const [key, val] of Object.entries<any>(args)) {
          if (!key.startsWith(BODY + ':')) continue;
          if (val.data) {
            properties[val.data] = { type: 'string' };
            found = true;
            continue;
          }
          const typed = propsOf(paramTypes[val.index]);
          if (typed.length) {
            for (const p of typed) {
              properties[p.name] = p.schema;
              if (p.required) required.push(p.name);
              found = true;
            }
          } else {
            const nm = paramNames(fn)[val.index];
            for (const f of nm ? inferFields(fn, nm) : []) {
              properties[f] = { type: 'string', description: INFERRED };
              found = true;
            }
          }
        }
        if (found) {
          op.requestBody = {
            required: required.length > 0,
            content: { 'application/json': { schema: { type: 'object', properties, ...(required.length ? { required } : {}) } } },
          };
          bodyAdded++;
        } else if (Object.keys(args).some((k) => k.startsWith(BODY + ':'))) {
          op.requestBody = {
            required: false,
            content: { 'application/json': { schema: { type: 'object', additionalProperties: true, description: 'Free-form object: the service reads the fields; no DTO declares them.' } } },
          };
          bodyAdded++;
        }
      }
    }
  }
  for (const [path, methods] of Object.entries(document.paths)) {
    for (const [verb, op] of Object.entries(methods as Record<string, any>)) {
      const note = NOTES[`${verb} ${path}`];
      if (note && op && typeof op === 'object') op.description = `${op.description || ''}

Test-sweep note: ${note}`.trim();
    }
  }
  return { queryAdded, bodyAdded };
}
