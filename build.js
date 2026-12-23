'use strict'

// The keywords' check as source text, for a bundler plugin that writes a
// validator at build time. It is the text withKeywords() runs, from the same
// emitters, so a compiled page and the runtime answer alike.
//
//   keywordSource(schema) ->
//     { none: true }                       no custom keyword in the schema
//     { refused: 'why' }                   leave withKeywords() in place
//     { constructors, check, errors, types }
//
// `constructors[i]` is the global the text names `c<i>`, `types[i]` the list
// it names `t<i>`, and `mk(keyword, path, types)` makes one error: makeError
// here. `check` and `errors` are function bodies over `d`.

const { compileNode, checkText, errorsText, makeError } = require('./index.js')._internals

// Constructors every JavaScript platform has under this name. Buffer is not
// one: a browser has none, and withKeywords() then leaves the check out. A
// name added to CONSTRUCTORS is known at run time only.
const GLOBALS = ['Object', 'Array', 'Function', 'Number', 'String', 'Date', 'RegExp', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Uint8Array', 'ArrayBuffer']

function keywordSource(schema) {
  const ops = compileNode(schema)
  const unknown = foreignName(schema)
  if (unknown !== null) return { refused: `instanceof: ${JSON.stringify(unknown)} is not a constructor every platform has` }
  if (ops.length === 0) return { none: true }
  const check = checkText(ops)
  const errors = errorsText(ops)
  // Both emitters number the constructors in the order they meet them.
  const constructors = check.ctors.map((C) => GLOBALS.find((n) => globalThis[n] === C))
  if (constructors.includes(undefined) || errors.ctors.length !== check.ctors.length || errors.ctors.some((C, i) => C !== check.ctors[i])) return { refused: 'a constructor was replaced in CONSTRUCTORS' }
  return { constructors, check: check.body, errors: errors.body, types: errors.typeLists }
}

// The first `instanceof` name, anywhere compileNode() looks, that is not in
// GLOBALS; null where there is none.
function foreignName(schema) {
  if (!schema || typeof schema !== 'object') return null
  if (schema.instanceof) {
    for (const t of Array.isArray(schema.instanceof) ? schema.instanceof : [schema.instanceof]) if (!GLOBALS.includes(t)) return String(t)
  }
  const under = []
  if (schema.properties) under.push(...Object.values(schema.properties))
  if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) under.push(schema.items)
  if (Array.isArray(schema.prefixItems)) under.push(...schema.prefixItems)
  for (const s of under) { const n = foreignName(s); if (n !== null) return n }
  return null
}

module.exports = { keywordSource, makeError }
