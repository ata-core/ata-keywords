'use strict'

// Every place a schema can hold a keyword, against ata's own engine with the
// two keywords given to it as custom ones (`keywords` option), which knows no
// walk of this package. For a random schema and document the package gives
// the engine's answer or throws by name; it never passes what the engine
// refuses. Documents hold JSON values, Dates and RegExps: the engine does
// not ask a custom keyword about a BigInt or a function on every path. All
// four forms of the check are held: generated and closures, the
// error list generated and walked. The entry under test comes from ATA, a
// module that exports Validator, for the 2.0 entries.

const assert = require('assert')
const path = require('path')
const { Validator } = require('ata-validator')
const { withKeywords, CONSTRUCTORS } = require('./index.js')
const { compileSchema, runOps, buildCheck, buildSource, buildErrorsSource } = require('./index.js')._internals

const list = (x) => Array.isArray(x) ? x : [x]
const keywords = {
  instanceof: { validate: (p, d) => list(p).some((n) => d instanceof CONSTRUCTORS[n]) },
  typeof: { validate: (p, d) => list(p).includes(typeof d) },
}

let seed = 0x2f6b
const rnd = (n) => { seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5; return (seed >>> 0) % n }
const pick = (a) => a[rnd(a.length)]
const KEYS = ['a', 'b', 'c~d', 'e/f', 'typeof']
const leaf = () => pick([() => ({ instanceof: 'Date' }), () => ({ instanceof: ['Date', 'RegExp'] }), () => ({ typeof: 'string' }), () => ({ typeof: ['number', 'object'] }), () => ({ type: 'object' }), () => ({}), () => true])()
const some = (make) => { const o = {}; for (const k of KEYS) if (rnd(3) === 0) o[k] = make(); return o }

// `d7`: draft-07 spellings, with keywords beside a $ref, which it ignores.
function schemaOf(depth, d7, branches) {
  if (depth === 0) return leaf()
  const s = rnd(4) === 0 ? leaf() : {}
  if (s === true) return s
  const sub = () => schemaOf(depth - 1, d7, branches)
  const n = 1 + rnd(2)
  for (let i = 0; i < n; i++) {
    switch (rnd(branches ? 13 : 7)) {
      case 0: s.properties = some(sub); break
      case 1: s.additionalProperties = sub(); break
      case 2: s.allOf = [sub(), sub()]; break
      case 3: if (d7) { s.items = [sub(), sub()]; s.additionalItems = sub() } else { s.prefixItems = [sub(), sub()]; s.items = sub() } break
      case 4: s.items = sub(); break
      case 5: s[d7 ? 'dependencies' : 'dependentSchemas'] = some(sub); break
      case 6: s.$ref = '#/' + (d7 ? 'definitions' : '$defs') + '/' + pick(['x', 'y', 'p~1q', 'none', 'loop']); break
      case 7: s.anyOf = [sub(), sub()]; break
      case 8: s.not = sub(); break
      case 9: s.if = sub(); s.then = sub(); break
      case 10: s.patternProperties = { '^a': sub() }; break
      case 11: s.contains = sub(); break
      default: s.oneOf = [sub(), sub()]
    }
  }
  return s
}
function rootOf(d7, branches) {
  const s = schemaOf(3, d7, branches)
  const root = s === true ? {} : s
  const D = d7 ? 'definitions' : '$defs'
  root[D] = {
    x: schemaOf(1, d7, branches && rnd(3) === 0),
    y: { properties: { a: { $ref: '#/' + D + '/y' }, b: leaf() } },
    'p/q': { allOf: [{ $ref: '#/' + D + '/x' }, leaf()] },
    none: { items: { $ref: '#/' + D + '/none' }, properties: { a: { $ref: '#/' + D + '/none' } } },
    loop: { allOf: [{ properties: { a: { $ref: '#/' + D + '/loop' } } }], typeof: pick(['object', ['object', 'string']]) },
    unused: { anyOf: [{ instanceof: 'Map' }] },
  }
  if (d7) root.$schema = 'http://json-schema.org/draft-07/schema#'
  return root
}
function valueOf(depth) {
  const r = rnd(depth > 0 ? 16 : 7)
  if (r === 0) return new Date(0)
  if (r === 1) return /x/
  if (r === 2) return 'text'
  if (r === 3) return 7
  if (r === 4) return null
  if (r === 5) return true
  if (r === 6) return ''
  if (r < 11) return Array.from({ length: rnd(4) }, () => valueOf(depth - 1))
  return some(() => valueOf(depth - 1))
}
// A document likely to pass: Dates where most of the checks look.
const mild = (depth) => depth === 0 || rnd(3) === 0 ? pick([new Date(0), new Date(0), 'text', {}]) : rnd(3) ? some(() => mild(depth - 1)) : Array.from({ length: rnd(4) }, () => mild(depth - 1))
const show = (x) => { try { return JSON.stringify(x, (k, v) => typeof v === 'bigint' ? v + 'n' : v) } catch { return String(x) } }

const Entry = process.env.ATA ? null : Validator
async function main() {
  const Under = Entry || (await import(process.env.ATA.startsWith('/') ? 'file://' + path.resolve(process.env.ATA) : process.env.ATA)).Validator
  const count = { same: 0, passed: 0, byKeyword: 0, threw: 0, refused: 0, checked: 0 }
  for (let i = 0; i < 6000; i++) {
    const d7 = i % 3 === 0
    const schema = rootOf(d7, i % 2 === 0)
    const engine = new Validator(schema, { keywords })
    const bare = new Validator(schema)
    const wrapped = withKeywords(new Under(JSON.parse(JSON.stringify(schema))))
    const compiled = compileSchema(JSON.parse(JSON.stringify(schema)), [])
    if (compiled.refused !== null) count.refused++; else if (compiled.ops.length > 0) count.checked++
    if (i % 2 === 1) assert.strictEqual(compiled.refused, null, 'refused without a branch: ' + compiled.refused + ' ' + show(schema))
    const forms = compiled.refused === null ? [buildSource(compiled), buildCheck(compiled.ops, compiled.defs)] : []
    const errors = compiled.refused === null ? buildErrorsSource(compiled) : null
    for (let j = 0; j < 8; j++) {
      const doc = j < 4 ? valueOf(3) : mild(3)
      const want = engine.isValidObject(doc)
      const note = () => show(schema) + ' ' + show(doc)
      let got
      try { got = wrapped.isValidObject(doc) } catch (e) {
        assert.ok(compiled.refused !== null && e instanceof TypeError && e.message.startsWith('@ata-project/keywords: '), e.stack + note())
        count.threw++
        // And again: the refusal is not said once and then forgotten.
        assert.throws(() => wrapped.isValidObject(doc), TypeError)
        assert.throws(() => wrapped.validate(doc).valid, TypeError)
        continue
      }
      if (compiled.refused !== null) { assert.strictEqual(got, false, 'passed under a refusal: ' + note()); continue }
      assert.strictEqual(got, want, note())
      const result = wrapped.validate(doc)
      assert.strictEqual(result.valid, want, note())
      const holds = bare.isValidObject(doc)
      if (!want) assert.ok(result.errors.length > 0, note())
      const walked = []
      runOps(doc, compiled.ops, '', walked, compiled.defs)
      for (const form of forms) assert.strictEqual(form(doc), walked.length === 0, note())
      assert.deepStrictEqual(errors(doc), walked.length > 0 ? walked : null, note())
      if (holds) assert.strictEqual(walked.length === 0, want, note())
      count.same++
      if (want) count.passed++
      if (holds && !want) count.byKeyword++
    }
  }
  assert.ok(count.passed > 3000 && count.byKeyword > 3000 && count.threw > 300 && count.checked > 1500, JSON.stringify(count))
  console.log('ata-keywords positions: the engine\'s answer on ' + count.same + ' documents, or a refusal by name (' + JSON.stringify(count) + ')')
}
main().catch((e) => { console.error(e); process.exit(1) })
