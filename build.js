'use strict'

// The keywords' check as source text, for a bundler plugin that writes a
// validator at build time. It is the text withKeywords() runs, from the same
// emitters, so a compiled page and the runtime answer alike.
//
//   keywordSource(schema) ->
//     { none: true }                       no custom keyword in the schema
//     { refused: 'why' }                   leave withKeywords() in place
//     { constructors, types, check, checkDefs, errors, errorsDefs }
//
// `constructors[i]` is the global the text names `c<i>`, `types[i]` the list
// it names `t<i>`, and `mk(keyword, path, types)` makes one error: makeError
// here. `check` and `errors` are function bodies over `d`; the functions a
// body calls are declared by `checkDefs` and `errorsDefs`, each set in a scope
// of its own, since both use the names `r<i>`.

const { compileSchema, checkText, errorsText, makeError } = require('./index.js')._internals

// Constructors every JavaScript platform has under this name. Buffer is not
// one: a browser has none. A name added to CONSTRUCTORS is known at run time
// only.
const GLOBALS = ['Object', 'Array', 'Function', 'Number', 'String', 'Date', 'RegExp', 'Promise', 'Map', 'Set', 'WeakMap', 'WeakSet', 'Uint8Array', 'ArrayBuffer']

function keywordSource(schema) {
  const compiled = compileSchema(schema, [])
  if (compiled.refused !== null) return { refused: compiled.refused }
  if (compiled.ops.length === 0) return { none: true }
  // Every name the check stands on, from the walk that wrote it.
  const foreign = new Set()
  const look = (ops) => {
    for (const op of ops) {
      if (op.type === 'instanceof') op.types.forEach((t) => { if (!GLOBALS.includes(t)) foreign.add(String(t)) })
      else if (op.type === 'prefixItems') op.tuple.forEach(look)
      else if (op.ops) look(op.ops)
    }
  }
  look(compiled.ops)
  compiled.defs.forEach(look)
  if (foreign.size > 0) return { refused: 'instanceof: ' + [...foreign].join(', ') + ' is not a constructor every platform has' }
  const check = checkText(compiled)
  const errors = errorsText(compiled)
  // Both emitters number the constructors in the order they meet them.
  const constructors = check.ctors.map((C) => GLOBALS.find((n) => globalThis[n] === C))
  if (constructors.includes(undefined) || errors.ctors.length !== check.ctors.length || errors.ctors.some((C, i) => C !== check.ctors[i])) return { refused: 'a constructor was replaced in CONSTRUCTORS' }
  return { constructors, types: errors.typeLists, check: check.body, checkDefs: check.defs, errors: errors.body, errorsDefs: errors.defs }
}

module.exports = { keywordSource, makeError }
