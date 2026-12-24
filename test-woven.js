'use strict'

// The check written into the engine's own walk has to answer as the check that
// walks the document by itself after the schema has accepted it: on random
// schemas, and on values where the two walks read differently.
const assert = require('assert')
const { Validator } = require('ata-validator')
const { withKeywords, _internals } = require('./index.js')

// Engines before 2.0 do not write the check into their walk, and read an array
// with names of its own differently in validate() and isValidObject().
const weaves = Number(require('ata-validator/package.json').version.split('.')[0]) >= 2

let seed = 11
const rnd = (n) => { seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff; return (seed >>> 8) % n }
const pick = (a) => a[rnd(a.length)]
const NAMES = ['a', 'b', 'c', 'constructor', 'x"y']

function leafOf () {
  return pick([
    () => ({ instanceof: 'Date' }), () => ({ type: 'object', properties: {}, instanceof: 'Date' }), () => ({ instanceof: ['Date', 'Map'] }),
    () => ({ typeof: 'function' }), () => ({ typeof: ['string', 'undefined'], maxLength: 3 }), () => ({ type: 'string', minLength: 1 }), () => ({}), () => ({ type: 'integer' }),
  ])()
}
const shared = [leafOf(), { type: 'object', properties: { a: { instanceof: 'Date' } }, required: ['a'] }]
function schemaOf (d) {
  if (d === 0) return rnd(4) ? leafOf() : pick(shared)
  if (!rnd(3)) { const s = { items: schemaOf(d - 1) }; if (rnd(5)) s.type = 'array'; if (!rnd(3)) s.maxItems = 2; return s }
  const s = { properties: {} }
  if (rnd(6)) s.type = 'object'
  for (let i = 1 + rnd(3); i > 0; i--) s.properties[pick(NAMES)] = schemaOf(rnd(d))
  if (rnd(4)) s.required = Object.keys(s.properties).filter(() => rnd(5))
  if (!rnd(5)) s.additionalProperties = rnd(2) ? false : schemaOf(0)
  if (!rnd(9)) s.allOf = [schemaOf(0)]
  if (!rnd(9)) s.instanceof = 'Object'
  if (!rnd(9)) s.anyOf = [{ required: ['a'] }, { minProperties: 1 }]
  return s
}
const LEAVES = [() => new Date(0), () => new Date(0), () => new Map(), () => 'ab', () => 'long', () => 3, () => null, () => undefined, () => () => 1, () => ({}), () => []]
let junk = 12
// Mostly what the schema asks for, now and then something else.
function valueOf (s, d) {
  if (!rnd(junk) || d > 5) return pick(LEAVES)()
  if (s.instanceof && !s.properties) return new Date(0)
  if (s.typeof) return s.typeof === 'function' ? () => 1 : 'ab'
  if (s.instanceof === 'Date') return new Date(0)
  if (s.$ref) return 4
  if (s.type === 'string') return s.format === 'uuid' ? '8c2d1f0a-1b1c-4d6e-9f10-0123456789ab' : 'ab'
  if (s.type === 'number') return 1.5
  if (s.enum) return s.enum[0]
  if (s.type === 'integer') return 4
  if (s.items) return Array.from({ length: rnd(3) }, () => valueOf(s.items, d + 1))
  if (!s.properties) return pick(LEAVES)()
  const own = {}
  const over = {}
  for (const k of Object.keys(s.properties)) {
    if (!(s.required || []).includes(k) && rnd(3) === 0) continue
    // A value the object only inherits is absent to the schema.
    ;(rnd(junk + 3) ? own : over)[k] = valueOf(s.properties[k], d + 1)
  }
  if (!rnd(12)) own.more = pick(LEAVES)()
  if (Object.keys(over).length > 0) return Object.assign(Object.create(over), own)
  const form = rnd(junk + 8)
  return form === 0 ? new Proxy(own, {}) : form === 1 ? Object.assign(Object.create(null), own) : form === 2 && weaves ? Object.assign([], own) : own
}
const list = (r) => r.valid ? 'ok' : JSON.stringify(r.errors.map((e) => [e.keyword, e.instancePath, e.schemaPath, e.params, e.message]))

// Parts that hold no keyword, beside those that do: what the engine writes for
// them, and where it moves its checks to, must not leave one of these out.
function beside (s, big) {
  const more = { ...s, properties: { ...s.properties } }
  if (rnd(2)) more.patternProperties = { '^p': { type: 'integer' } }
  if (!rnd(3)) more.if = { required: ['b'], properties: { b: { type: 'string' } } }, more.then = { maxProperties: 60 }, more.else = { minProperties: 0 }
  if (!rnd(3)) more.oneOf = [{ required: ['a'] }, { not: { required: ['a'] } }]
  if (!rnd(3)) more.properties.r = { $ref: '#/$defs/plain' }, more.$defs = { plain: { type: ['object', 'integer'], properties: { m: { format: 'email', type: 'string' } } } }
  if (!rnd(4)) more.properties.e = { enum: ['x', { k: 1 }, 3] }
  if (!rnd(5) && more.additionalProperties === undefined) more.unevaluatedProperties = { type: ['object', 'integer', 'string', 'null', 'array'] }
  // Enough text for the engine to write parts of its walk as functions.
  if (big) {
    for (let i = 0; i < 40; i++) {
      more.properties['q' + i] = { type: 'object', properties: { u: { type: 'string', format: 'uuid' }, n: { type: 'number', multipleOf: 0.5 }, w: { enum: ['one', 'two', i] }, z: { type: 'array', maxItems: 5, items: { type: 'object', properties: { s: { type: 'string', pattern: '^[a-z]+|' + i }, d: { instanceof: 'Date' } }, required: ['d'] } } }, required: ['z'] }
    }
    more.type = 'object'
    more.required = Object.keys(more.properties)
  }
  return more
}
const count = { compared: 0, accepted: 0, byKeyword: 0, offered: 0, woven: 0 }
const parsed = (v, text) => { const r = v.validateAndParse(text); return r.valid }
function compare (label, schemas, make, options, docs) {
  const n = { compared: 0, accepted: 0, byKeyword: 0, offered: 0, woven: 0 }
  for (let i = 0; i < schemas; i++) {
    const schema = make()
    const compiled = _internals.compileSchema(schema, [])
    if (compiled.refused !== null || compiled.ops.length === 0) continue
    const fresh = () => options ? new Validator(schema, options) : new Validator(schema)
    const v = withKeywords(fresh())
    const plain = fresh()
    const check = _internals.buildCheck(compiled.ops, compiled.defs)
    if (_internals.wovenOf(schema, compiled) !== null) n.offered++
    for (let k = 0; k < docs; k++) {
      const doc = valueOf(schema, 0)
      const copy = options ? structured(doc) : doc
      const schemaSays = plain.validate(copy).valid
      // Under an option that writes to the document, the check reads what the
      // engine left.
      const want = schemaSays && check(copy)
      const where = () => label + ' ' + JSON.stringify(schema).slice(0, 1500) + ' on ' + require('util').inspect(doc, { depth: 6 })
      if (!options) assert.strictEqual(v.isValidObject(doc), want, where())
      const r = v.validate(doc)
      assert.strictEqual(r.valid, want, where())
      if (!want) {
        const alone = []
        _internals.runOps(copy, compiled.ops, '', alone, compiled.defs)
        assert.ok(r.errors.length > 0, where())
        if (alone.length > 0) assert.strictEqual(list({ valid: false, errors: r.errors.slice(-alone.length) }), list({ valid: false, errors: alone }), where())
        if (schemaSays) { n.byKeyword++; assert.strictEqual(r.errors.length, alone.length, where()) }
      } else n.accepted++
      n.compared++
      if (options || k % 4 !== 0) continue
      const text = JSON.stringify(doc)
      if (text === undefined) continue
      const back = JSON.parse(text)
      const wantText = plain.validate(back).valid && check(back)
      assert.strictEqual(v.validateJSON(text).valid, wantText, 'validateJSON ' + where())
      assert.strictEqual(v.isValidJSON(text), wantText, 'isValidJSON ' + where())
      assert.strictEqual(parsed(v, text), wantText, 'validateAndParse ' + where())
    }
    if (/_xt0/.test(Function.prototype.toString.call(v.isValidObject))) n.woven++
  }
  console.log('ata-keywords woven, ' + label + ': ' + JSON.stringify(n))
  for (const k of Object.keys(n)) count[k] += n[k]
  return n
}
// A copy that keeps the prototypes and the instances.
function structured (d) {
  if (d === null || typeof d !== 'object' || d instanceof Date || d instanceof Map) return d
  if (Array.isArray(d)) { const a = Array.from(d, structured); for (const k of Object.keys(d)) a[k] = structured(d[k]); return a }
  const o = Object.create(Object.getPrototypeOf(d))
  for (const k of Object.keys(d)) o[k] = structured(d[k])
  return o
}

const objects = () => { let s; do s = schemaOf(3); while (!s.properties); return s }
const results = [
  compare('random', 4000, () => schemaOf(3), null, 12),
  // Past the calls after which the engine takes up its later forms.
  compare('many calls', 250, () => schemaOf(3), null, 200),
  compare('beside others', 2500, () => beside(objects(), false), null, 12),
  compare('draft 7', 800, () => ({ $schema: 'http://json-schema.org/draft-07/schema#', ...schemaOf(3) }), null, 12),
  compare('defaults', 500, () => { const s = objects(); s.properties.dd = { type: 'integer', default: 1 }; return s }, { useDefaults: true }, 12),
  compare('coerceTypes', 500, () => schemaOf(3), { coerceTypes: true }, 12),
  compare('removeAdditional', 800, () => ({ ...objects(), additionalProperties: false }), { removeAdditional: true }, 12),
]
junk = 600
results.push(compare('large', 60, () => beside(objects(), true), null, 90))
junk = 12
// A name of the schema on Object.prototype. Engines before 2.0 answer a plain
// schema differently from one validator to the next there.
for (const name of weaves ? ['a', 'b'] : []) {
  // eslint-disable-next-line no-extend-native
  Object.defineProperty(Object.prototype, name, { value: new Date(0), configurable: true, writable: true, enumerable: false })
  try { results.push(compare('Object.prototype.' + name, 500, () => schemaOf(3), null, 12)) } finally { delete Object.prototype[name] }
}
for (const n of results) assert.ok(n.compared > 1000 && n.accepted > 100 && n.byKeyword > 50, JSON.stringify(n))
if (weaves) for (const i of [0, 1, 2, 3, 7]) assert.ok(results[i].woven > 15, JSON.stringify(results[i]))
console.log('ata-keywords woven: answered as by the separate walk ' + JSON.stringify(count))
