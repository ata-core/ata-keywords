'use strict'

// Custom keywords for ata-validator.
// These are not part of JSON Schema spec, they extend ata
// with JavaScript-specific type checks.
//
// Usage:
//   const { Validator } = require('ata-validator')
//   const { withKeywords } = require('ata-keywords')
//
//   const v = withKeywords(new Validator({
//     type: 'object',
//     properties: {
//       createdAt: { instanceof: 'Date' },
//       pattern: { instanceof: 'RegExp' },
//       images: {
//         type: 'array',
//         items: { properties: { takenAt: { instanceof: 'Date' } } }
//       }
//     }
//   }))

const CONSTRUCTORS = {
  Object,
  Array,
  Function,
  Number,
  String,
  Date,
  RegExp,
  Promise,
  Map,
  Set,
  WeakMap,
  WeakSet,
  Buffer: typeof Buffer !== 'undefined' ? Buffer : undefined,
  Uint8Array,
  ArrayBuffer,
}

// Where the keywords are looked for. This package answers after the schema
// has: a value passes when the schema takes it and the check here does. So a
// keyword can be checked wherever the schema's own answer needs the subschema
// to hold, with nothing deciding in between: `properties`, `items`,
// `prefixItems`, `additionalProperties`, `dependentSchemas`, `allOf`, `$ref`.
// Under `anyOf`, `oneOf`, `not`, `if` and the like a failing keyword would
// change which branch holds, and that is the engine's to say. A keyword there
// is refused, by a TypeError that names the place, and never skipped.
const BRANCHING = {
  anyOf: 'list', oneOf: 'list', not: 'one', contains: 'one', propertyNames: 'one',
  patternProperties: 'map', unevaluatedProperties: 'one', unevaluatedItems: 'one',
  propertyDependencies: 'maps',
}
const isNode = (s) => s !== null && typeof s === 'object' && !Array.isArray(s)
const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
const pointer = (key) => String(key).replace(/~/g, '~0').replace(/\//g, '~1')

// Whether the text of a schema can hold a keyword at all: a cheap no for the
// schemas that have none.
function mentions(value, seen) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return false
  seen.add(value)
  if (value.instanceof || value.typeof) return true
  for (const k of Object.keys(value)) if (mentions(value[k], seen)) return true
  return false
}

// Compile-time: turn a schema into a list of ops that validate a single value.
// `instanceof` and `typeof` become leaf ops, the places above recurse. A schema
// with no custom keyword produces no ops, so it stays zero-overhead. A schema
// that refers to itself has the repeated part in `defs`, which `call` ops name.
// `docs` are the other documents a $ref may reach. Returns
// { ops, defs, refused }, `refused` the reason a keyword cannot be checked.
function compileSchema(root, docs) {
  const others = docs || []
  const none = { ops: [], defs: [], refused: null }
  if (!isNode(root)) return none
  if (!mentions(root, new Set()) && !others.some((d) => mentions(d, new Set()))) return none

  // Drafts up to 7 read nothing beside a $ref. ata's Node entry hands over
  // the schema already rewritten to the newer names; the others hand it over
  // as it was written.
  const old = typeof root.$schema === 'string' && /draft-0[3-7]/.test(root.$schema)
  const idOf = (s) => {
    const id = typeof s.$id === 'string' ? s.$id : old && typeof s.id === 'string' ? s.id : null
    return id !== null && id[0] !== '#' ? id : null
  }
  let refused = null
  const refuse = (why) => { if (refused === null) refused = why }

  // The subschemas of a node, each as [subschema, pointer below the node, kind].
  // kind: 'here' the same value and always; 'child' a value below, always;
  // 'branch' anything the engine decides on.
  const parts = (s) => {
    if (old && typeof s.$ref === 'string') return []
    const out = []
    const add = (sub, at, kind) => { if (isNode(sub)) out.push([sub, at, kind]) }
    const map = (name, kind) => { if (isNode(s[name])) for (const k of Object.keys(s[name])) add(s[name][k], '/' + name + '/' + pointer(k), kind) }
    const list = (name, kind) => { if (Array.isArray(s[name])) s[name].forEach((x, i) => add(x, '/' + name + '/' + i, kind)) }
    map('properties', 'child')
    list('prefixItems', 'child')
    list('items', 'child')
    add(s.items, '/items', 'child')
    if (Array.isArray(s.items)) add(s.additionalItems, '/additionalItems', 'child')
    // Which keys are left for it follows from the engine's reading of the
    // patterns where there are any.
    add(s.additionalProperties, '/additionalProperties', isNode(s.patternProperties) && Object.keys(s.patternProperties).length > 0 ? 'branch' : 'child')
    list('allOf', 'here')
    map('dependentSchemas', 'here')
    map('dependencies', 'here')
    for (const name of Object.keys(BRANCHING)) {
      const form = BRANCHING[name]
      if (form === 'one') add(s[name], '/' + name, 'branch')
      else if (form === 'list') list(name, 'branch')
      else if (form === 'map') map(name, 'branch')
      else if (isNode(s[name])) for (const k of Object.keys(s[name])) if (isNode(s[name][k])) for (const v of Object.keys(s[name][k])) add(s[name][k][v], '/' + name + '/' + pointer(k) + '/' + pointer(v), 'branch')
    }
    if (s.if !== undefined) for (const name of ['if', 'then', 'else']) add(s[name], '/' + name, 'branch')
    return out
  }
  const bearing = (s) => !!(s.instanceof || s.typeof) && !(old && typeof s.$ref === 'string')

  // Every node with a name of its own, in this document and the others: what
  // a $ref that is not a pointer can mean.
  let named = null
  const collect = () => {
    if (named !== null) return named
    named = others.filter(isNode)
    const seen = new Set()
    const visit = (v) => {
      if (v === null || typeof v !== 'object' || seen.has(v)) return
      seen.add(v)
      if (isNode(v) && (idOf(v) !== null || typeof v.$id === 'string' || typeof v.$anchor === 'string' || typeof v.$dynamicAnchor === 'string' || v.$recursiveAnchor === true)) named.push(v)
      for (const k of Object.keys(v)) visit(v[k])
    }
    visit(root)
    return named
  }

  // A pointer is read from the resource it stands in; undefined where it does
  // not lead to a subschema of that resource.
  const follow = (ref, base) => {
    if (ref === '#') return base
    if (ref.slice(0, 2) !== '#/') return undefined
    let at = base
    let text
    try { text = decodeURIComponent(ref.slice(2)) } catch { return undefined }
    for (const raw of text.split('/')) {
      let key = raw.replace(/~1/g, '/').replace(/~0/g, '~')
      if (at === null || typeof at !== 'object') return undefined
      if (at !== base && isNode(at) && idOf(at) !== null) return undefined
      if (!own(at, key) && key === 'definitions' && own(at, '$defs')) key = '$defs'
      if (!own(at, key)) return undefined
      at = at[key]
    }
    if (typeof at === 'boolean') return at
    if (!isNode(at) || (at !== base && idOf(at) !== null)) return undefined
    return at
  }

  // Whether a keyword is anywhere the engine can get to from a node.
  const reaches = (node, base, seen) => {
    if (seen.has(node)) return false
    seen.add(node)
    if (node !== base && idOf(node) !== null) base = node
    if (bearing(node)) return true
    for (const [sub] of parts(node)) if (reaches(sub, base, seen)) return true
    return refsOf(node).some(([name, ref]) => {
      const to = name === '$ref' ? follow(ref, base) : undefined
      if (to !== undefined) return isNode(to) && reaches(to, base, seen)
      return unnamed(ref, seen)
    })
  }
  const refsOf = (s) => ['$ref', '$dynamicRef', '$recursiveRef'].filter((n) => typeof s[n] === 'string').map((n) => [n, s[n]])
  // A reference that is not a pointer in its own resource: it may mean any
  // named node, or, for a pointer that was not followed, any node at all.
  const unnamed = (ref, seen) => {
    if (collect().some((n) => reaches(n, n, seen))) return true
    return /^#(\/|$)/.test(ref) && mentions(root, new Set())
  }

  // The ops for a value held to `node`: its own keywords and those of every
  // subschema held to the same value. `held` are the nodes already being read
  // for this value; reading one twice adds nothing, and would not end.
  const here = (node, base, at, held) => {
    const ops = []
    if (held.includes(node)) return ops
    const now = held.concat(node)
    if (node !== base && idOf(node) !== null) base = node
    if (bearing(node)) {
      if (node.instanceof) {
        const types = Array.isArray(node.instanceof) ? node.instanceof : [node.instanceof]
        const known = types.filter((t) => own(CONSTRUCTORS, t))
        if (known.length === 0) refuse('instanceof at "#' + at + '" names no constructor in CONSTRUCTORS: ' + types.join(', '))
        // A name the platform has no constructor for (Buffer in a browser)
        // stays in the error; no value is an instance of it.
        ops.push({ type: 'instanceof', ctors: known.map((t) => CONSTRUCTORS[t]).filter(Boolean), types })
      }
      if (node.typeof) ops.push({ type: 'typeof', types: Array.isArray(node.typeof) ? node.typeof : [node.typeof] })
    }
    for (const [name, ref] of refsOf(node)) {
      const to = name === '$ref' ? follow(ref, base) : undefined
      if (to !== undefined) { if (isNode(to)) ops.push(...here(to, base, ref.slice(1), now)) } else if (unnamed(ref, new Set())) refuse('a custom keyword may stand behind ' + name + ' "' + ref + '" at "#' + at + '", which this package does not follow; write the $ref as a pointer in the same schema, "#/..."')
    }
    if (old && typeof node.$ref === 'string') return ops
    for (const [sub, below, kind] of parts(node)) {
      if (kind === 'branch' && reaches(sub, base, new Set())) {
        refuse('instanceof and typeof are not checked under "' + below.split('/')[1] + '", and a schema has one at or behind "#' + at + below + '"')
      }
    }
    if (Array.isArray(node.allOf)) node.allOf.forEach((s, i) => { if (isNode(s)) ops.push(...here(s, base, at + '/allOf/' + i, now)) })
    for (const name of ['dependentSchemas', 'dependencies']) {
      if (!isNode(node[name])) continue
      for (const key of Object.keys(node[name])) {
        const s = node[name][key]
        if (!isNode(s)) continue
        const list = here(s, base, at + '/' + name + '/' + pointer(key), now)
        if (list.length > 0) ops.push({ type: 'has', key, ops: list })
      }
    }
    if (isNode(node.properties)) {
      for (const key of Object.keys(node.properties)) {
        const list = child(node.properties[key], base, at + '/properties/' + pointer(key))
        if (list.length > 0) ops.push({ type: 'prop', key, ops: list })
      }
    }
    if (isNode(node.additionalProperties) && !(isNode(node.patternProperties) && Object.keys(node.patternProperties).length > 0)) {
      const list = child(node.additionalProperties, base, at + '/additionalProperties')
      if (list.length > 0) ops.push({ type: 'additional', names: isNode(node.properties) ? Object.keys(node.properties) : [], ops: list })
    }
    // The leading items by position, then one schema for those after them, as
    // `prefixItems` and `items`, or `items` and `additionalItems` before 2020-12.
    const [lead, rest, restAt] = Array.isArray(node.items) ? [node.items, node.additionalItems, '/additionalItems'] : [Array.isArray(node.prefixItems) ? node.prefixItems : [], node.items, '/items']
    const tuple = lead.map((s, i) => child(s, base, at + (lead === node.items ? '/items/' : '/prefixItems/') + i))
    if (tuple.some((o) => o.length > 0)) ops.push({ type: 'prefixItems', tuple })
    const item = child(rest, base, at + restAt)
    if (item.length > 0) ops.push({ type: 'items', from: lead.length, ops: item })
    return ops
  }

  // The ops for a value below: read once per node, and called by name where a
  // schema comes back to one it is still reading.
  const defs = []
  const state = new Map()
  const callTo = (s) => { if (s.id === null) { s.id = defs.length; defs.push(s) } return [{ type: 'call', id: s.id }] }
  const child = (node, base, at) => {
    if (!isNode(node)) return []
    // A node that is only a pointer is its target, so a list and the schema
    // it repeats are one.
    const known = state.get(node)
    if (known) return known.ops === null || !known.ops.every((o) => o.type === 'instanceof' || o.type === 'typeof') ? callTo(known) : known.ops
    const s = { id: null, ops: null }
    state.set(node, s)
    s.ops = here(node, base, at, [])
    return s.id === null ? s.ops : [{ type: 'call', id: s.id }]
  }
  const ops = child(root, root, '')

  // A part that refers to itself and has no keyword drops out.
  const live = new Set()
  const bears = (list) => list.some((o) => o.type === 'instanceof' || o.type === 'typeof' || (o.type === 'call' ? live.has(o.id) : o.type === 'prefixItems' ? o.tuple.some(bears) : bears(o.ops)))
  for (let grew = true; grew;) { grew = false; defs.forEach((d, i) => { if (!live.has(i) && bears(d.ops)) { live.add(i); grew = true } }) }
  const strip = (list) => list.filter((o) => bears([o])).map((o) => o.type === 'prefixItems' ? { type: o.type, tuple: o.tuple.map(strip) } : o.ops ? { ...o, ops: strip(o.ops) } : o)
  return { ops: strip(ops), defs: defs.map((d) => strip(d.ops)), refused }
}

// Errors are built at failure time, not compile time: the valid path never
// allocates, and array elements get a precise instancePath with their index.
function makeError(keyword, path, types) {
  const expected = types.join(' | ')
  return {
    keyword,
    instancePath: path,
    schemaPath: '',
    params: { expected },
    message: 'expected ' + keyword + ' ' + expected,
  }
}

const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)

function runOps(value, ops, path, errors, defs) {
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (op.type === 'instanceof') {
      let match = false
      for (let j = 0; j < op.ctors.length; j++) {
        if (value instanceof op.ctors[j]) { match = true; break }
      }
      if (!match) errors.push(makeError('instanceof', path, op.types))
    } else if (op.type === 'typeof') {
      let match = false
      for (let j = 0; j < op.types.length; j++) {
        if (typeof value === op.types[j]) { match = true; break }
      }
      if (!match) errors.push(makeError('typeof', path, op.types))
    } else if (op.type === 'prop') {
      // Missing properties are ata's job (required); the custom keyword only
      // constrains present values.
      if (value && typeof value === 'object') {
        const v = value[op.key]
        if (v !== undefined) runOps(v, op.ops, path + '/' + pointer(op.key), errors, defs)
      }
    } else if (op.type === 'items') {
      if (Array.isArray(value)) {
        for (let k = op.from; k < value.length; k++) {
          runOps(value[k], op.ops, path + '/' + k, errors, defs)
        }
      }
    } else if (op.type === 'prefixItems') {
      if (Array.isArray(value)) {
        const n = op.tuple.length < value.length ? op.tuple.length : value.length
        for (let k = 0; k < n; k++) {
          if (op.tuple[k].length > 0) runOps(value[k], op.tuple[k], path + '/' + k, errors, defs)
        }
      }
    } else if (op.type === 'additional') {
      if (isObject(value)) {
        for (const k of Object.keys(value)) if (!op.names.includes(k)) runOps(value[k], op.ops, path + '/' + pointer(k), errors, defs)
      }
    } else if (op.type === 'has') {
      if (isObject(value) && own(value, op.key) && value[op.key] !== undefined) runOps(value, op.ops, path, errors, defs)
    } else if (op.type === 'call') {
      runOps(value, defs[op.id], path, errors, defs)
    }
  }
}

// Validation time: a closure tree built once from the ops. It answers with a
// boolean and allocates nothing, so a value that satisfies the keywords costs
// only the property reads it takes to reach them. The error walk above runs
// only after this one has said no.
function buildCheck(ops, defs) {
  const built = []
  const def = (id) => built[id] || (built[id] = closures(defs[id], def))
  return closures(ops, def)
}

function closures(ops, def) {
  const checks = []
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]
    if (op.type === 'instanceof') {
      const ctors = op.ctors
      if (ctors.length === 1) {
        const C = ctors[0]
        checks.push((v) => v instanceof C)
      } else {
        checks.push((v) => {
          for (let j = 0; j < ctors.length; j++) if (v instanceof ctors[j]) return true
          return false
        })
      }
    } else if (op.type === 'typeof') {
      const types = op.types
      if (types.length === 1) {
        const t = types[0]
        checks.push((v) => typeof v === t)
      } else {
        checks.push((v) => {
          for (let j = 0; j < types.length; j++) if (typeof v === types[j]) return true
          return false
        })
      }
    } else if (op.type === 'prop') {
      const key = op.key
      const child = closures(op.ops, def)
      checks.push((v) => {
        if (v === null || typeof v !== 'object') return true
        const inner = v[key]
        return inner === undefined ? true : child(inner)
      })
    } else if (op.type === 'items') {
      const child = closures(op.ops, def)
      const from = op.from
      checks.push((v) => {
        if (!Array.isArray(v)) return true
        for (let k = from; k < v.length; k++) if (!child(v[k])) return false
        return true
      })
    } else if (op.type === 'prefixItems') {
      const tuple = op.tuple.map((o) => (o.length > 0 ? closures(o, def) : null))
      checks.push((v) => {
        if (!Array.isArray(v)) return true
        const n = tuple.length < v.length ? tuple.length : v.length
        for (let k = 0; k < n; k++) {
          const c = tuple[k]
          if (c !== null && !c(v[k])) return false
        }
        return true
      })
    } else if (op.type === 'additional') {
      const child = closures(op.ops, def)
      const names = op.names
      checks.push((v) => {
        if (!isObject(v)) return true
        for (const k of Object.keys(v)) if (!names.includes(k) && !child(v[k])) return false
        return true
      })
    } else if (op.type === 'has') {
      const child = closures(op.ops, def)
      const key = op.key
      checks.push((v) => !isObject(v) || !own(v, key) || v[key] === undefined || child(v))
    } else if (op.type === 'call') {
      const id = op.id
      checks.push((v) => def(id)(v))
    }
  }
  if (checks.length === 1) return checks[0]
  return (v) => {
    for (let i = 0; i < checks.length; i++) if (!checks[i](v)) return false
    return true
  }
}

// The fastest form of this check is the one that decides everything before
// the first value arrives: the ops become source, the paths become plain
// property reads, and the constructors become locals, so a call runs straight
// through with no dispatch and no closure per node. Environments that block
// code generation fall back to buildCheck above, which answers identically.
// Pieces of source both emitters write.
const eachKey = (expr, k, names) => 'if(' + objectText(expr) + ')for(const ' + k + ' of Object.keys(' + expr + ')){' +
  (names.length > 0 ? 'if(' + names.map((x) => k + '===' + JSON.stringify(x)).join('||') + ')continue\n' : '')
const objectText = (expr) => expr + '!==null&&typeof ' + expr + "==='object'&&!Array.isArray(" + expr + ')'
const hasKey = (expr, key) => 'if(' + objectText(expr) + '&&Object.prototype.hasOwnProperty.call(' + expr + ',' + JSON.stringify(key) + ')&&' + expr + '[' + JSON.stringify(key) + ']!==undefined)'

function checkText({ ops, defs }) {
  const ctors = []
  let n = 0
  const name = () => '_' + n++

  const ctorRef = (C) => {
    let i = ctors.indexOf(C)
    if (i === -1) i = ctors.push(C) - 1
    return 'c' + i
  }

  const emit = (list, expr) => {
    let out = ''
    for (let i = 0; i < list.length; i++) {
      const op = list[i]
      if (op.type === 'instanceof') {
        const test = op.ctors.map((C) => expr + ' instanceof ' + ctorRef(C)).join('||') || 'false'
        out += 'if(!(' + test + '))return false\n'
      } else if (op.type === 'typeof') {
        const test = op.types.map((t) => 'typeof ' + expr + '===' + JSON.stringify(t)).join('||')
        out += 'if(!(' + test + '))return false\n'
      } else if (op.type === 'prop') {
        const v = name()
        out += 'if(' + expr + '!==null&&typeof ' + expr + "==='object'){"
        out += 'const ' + v + '=' + expr + '[' + JSON.stringify(op.key) + ']\n'
        out += 'if(' + v + '!==undefined){\n' + emit(op.ops, v) + '}}\n'
      } else if (op.type === 'items') {
        const k = name()
        const e = name()
        out += 'if(Array.isArray(' + expr + ')){'
        out += 'for(let ' + k + '=' + op.from + ';' + k + '<' + expr + '.length;' + k + '++){'
        out += 'const ' + e + '=' + expr + '[' + k + ']\n' + emit(op.ops, e) + '}}\n'
      } else if (op.type === 'prefixItems') {
        for (let j = 0; j < op.tuple.length; j++) {
          if (op.tuple[j].length === 0) continue
          const e = name()
          out += 'if(Array.isArray(' + expr + ')&&' + expr + '.length>' + j + '){'
          out += 'const ' + e + '=' + expr + '[' + j + ']\n' + emit(op.tuple[j], e) + '}\n'
        }
      } else if (op.type === 'additional') {
        const k = name()
        const e = name()
        out += eachKey(expr, k, op.names) + 'const ' + e + '=' + expr + '[' + k + ']\n' + emit(op.ops, e) + '}\n'
      } else if (op.type === 'has') {
        out += hasKey(expr, op.key) + '{\n' + emit(op.ops, expr) + '}\n'
      } else if (op.type === 'call') {
        out += 'if(!r' + op.id + '(' + expr + '))return false\n'
      }
    }
    return out
  }

  const body = emit(ops, 'd') + 'return true\n'
  const own = defs.map((list, i) => list.length > 0 ? 'function r' + i + '(d){\n' + emit(list, 'd') + 'return true\n}\n' : '').join('')
  return { ctors, body, defs: own }
}

// Where in the schema the checks belong, for an engine that writes them into
// its own walk: { schema, root, names, values, nodes }. `root` is a copy of the
// schema in which every place a check stands is an object of its own, so that
// the engine can tell a place it missed from one it wrote, and `nodes` leads
// from such an object to the text that checks a value held to it. A second walk over the document is
// what that saves. Null where the two walks could part: only `properties` and
// `items` are followed, and through a property only when it is required, since
// the engine takes an inherited value as absent and the walk here reads it.
function wovenOf(root, compiled) {
  const values = []
  const nodes = new Map()
  const test = (op, expr) => {
    if (op.type === 'typeof') return op.types.map((t) => 'typeof ' + expr + '===' + JSON.stringify(t)).join('||')
    return op.ctors.map((C) => {
      let i = values.indexOf(C)
      if (i === -1) i = values.push(C) - 1
      return expr + ' instanceof _xt' + i
    }).join('||') || 'false'
  }
  const leaf = (op) => op.type === 'instanceof' || op.type === 'typeof'
  const visit = (from, list) => {
    const node = { ...from }
    // A node held in two places is one definition. No reference is followed
    // here, so none of them can lead back into itself.
    const ops = list.length === 1 && list[0].type === 'call' ? compiled.defs[list[0].id] : list
    for (const k of ['$ref', '$dynamicRef', '$recursiveRef', 'allOf', 'dependentSchemas', 'dependencies']) if (node[k] !== undefined) return null
    const parts = []
    for (const op of ops) {
      if (leaf(op)) parts.push((v) => 'if(!(' + test(op, v) + '))return false')
      else if (op.type === 'prop') {
        const at = JSON.stringify(op.key)
        const always = Array.isArray(node.required) && node.required.includes(op.key) && node.type === 'object'
        const sub = own(node.properties, op.key) ? node.properties[op.key] : null
        if (always && isNode(sub)) {
          const copy = visit(sub, op.ops)
          if (copy === null) return null
          node.properties = { ...node.properties, [op.key]: copy }
        } else if (op.ops.every(leaf)) {
          parts.push((v) => 'if(' + v + '!==null&&typeof ' + v + "==='object'){const _xv=" + v + '[' + at + '];if(_xv!==undefined&&!(' + op.ops.map((o) => '(' + test(o, '_xv') + ')').join('&&') + '))return false}')
        } else return null
      } else {
        if (op.type !== 'items' || op.from !== 0 || !isNode(node.items)) return null
        node.items = visit(node.items, op.ops)
        if (node.items === null) return null
      }
    }
    if (parts.length > 0) nodes.set(node, (v) => parts.map((f) => f(v)).join('\n'))
    return node
  }
  const copy = visit(root, compiled.ops)
  if (copy === null) return null
  // Written once here, so that the names are known before the engine asks.
  for (const f of nodes.values()) f('d')
  return { schema: root, root: copy, names: values.map((_, i) => '_xt' + i), values, nodes }
}

function buildSource(compiled) {
  const { ctors, body, defs } = checkText(compiled)
  const head = ctors.map((_, i) => 'const c' + i + '=C[' + i + ']').join('\n')
  try {
    // eslint-disable-next-line no-new-func
    const make = new Function('C', head + '\n' + defs + 'return function(d){\n' + body + '}')
    return make(ctors)
  } catch {
    // Content-Security-Policy, or any other place new Function is refused.
    return null
  }
}

// The error walk as source, for the same reason the check above is: runOps
// builds the path string of every node it passes, `path + '/' + key`, on the
// way to finding out whether anything failed there, which on a product with a
// dozen nested values was most of what reading the keyword errors cost. Here
// the path is a list of literal parts and loop indexes that is only joined
// when an error is pushed. The output is runOps' output, error for error.
function errorsText({ ops, defs }) {
  const ctors = []
  const typeLists = []
  let n = 0
  const name = () => '_' + n++

  const ctorRef = (C) => {
    let i = ctors.indexOf(C)
    if (i === -1) i = ctors.push(C) - 1
    return 'c' + i
  }
  const typesRef = (types) => {
    typeLists.push(types)
    return 't' + (typeLists.length - 1)
  }
  // `parts` alternate between literal text and index variables; adjacent
  // literals are merged so a static path is a single string constant.
  const pathExpr = (parts) => {
    if (parts.length === 0) return '""'
    return parts.map((p) => (p.v ? p.v : JSON.stringify(p.s))).join('+')
  }
  const addLit = (parts, text) => {
    const last = parts[parts.length - 1]
    if (last && !last.v) return parts.slice(0, -1).concat({ s: last.s + text })
    return parts.concat({ s: text })
  }

  const emit = (list, expr, parts) => {
    let out = ''
    for (let i = 0; i < list.length; i++) {
      const op = list[i]
      if (op.type === 'instanceof') {
        const test = op.ctors.map((C) => expr + ' instanceof ' + ctorRef(C)).join('||') || 'false'
        out += 'if(!(' + test + '))_e.push(mk("instanceof",' + pathExpr(parts) + ',' + typesRef(op.types) + '))\n'
      } else if (op.type === 'typeof') {
        const test = op.types.map((t) => 'typeof ' + expr + '===' + JSON.stringify(t)).join('||')
        out += 'if(!(' + test + '))_e.push(mk("typeof",' + pathExpr(parts) + ',' + typesRef(op.types) + '))\n'
      } else if (op.type === 'prop') {
        const v = name()
        out += 'if(' + expr + '&&typeof ' + expr + "==='object'){"
        out += 'const ' + v + '=' + expr + '[' + JSON.stringify(op.key) + ']\n'
        out += 'if(' + v + '!==undefined){\n' + emit(op.ops, v, addLit(parts, '/' + pointer(op.key))) + '}}\n'
      } else if (op.type === 'items') {
        const k = name()
        const e = name()
        out += 'if(Array.isArray(' + expr + ')){'
        out += 'for(let ' + k + '=' + op.from + ';' + k + '<' + expr + '.length;' + k + '++){'
        out += 'const ' + e + '=' + expr + '[' + k + ']\n' + emit(op.ops, e, addLit(parts, '/').concat({ v: k })) + '}}\n'
      } else if (op.type === 'prefixItems') {
        const m = name()
        out += 'if(Array.isArray(' + expr + ')){const ' + m + '=' + expr + '.length\n'
        for (let j = 0; j < op.tuple.length; j++) {
          if (op.tuple[j].length === 0) continue
          const e = name()
          out += 'if(' + m + '>' + j + '){const ' + e + '=' + expr + '[' + j + ']\n' + emit(op.tuple[j], e, addLit(parts, '/' + j)) + '}\n'
        }
        out += '}\n'
      } else if (op.type === 'additional') {
        const k = name()
        const e = name()
        const at = '(' + k + ".replace(/~/g,'~0').replace(/\\//g,'~1'))"
        out += eachKey(expr, k, op.names) + 'const ' + e + '=' + expr + '[' + k + ']\n' + emit(op.ops, e, addLit(parts, '/').concat({ v: at })) + '}\n'
      } else if (op.type === 'has') {
        out += hasKey(expr, op.key) + '{\n' + emit(op.ops, expr, parts) + '}\n'
      } else if (op.type === 'call') {
        // The call takes the path as text, made for every item it is asked
        // about; written in place, a path is only made for an error.
        if (short(defs[op.id])) out += emit(defs[op.id], expr, parts)
        else out += 'r' + op.id + '(' + expr + ',' + pathExpr(parts) + ',_e)\n'
      }
    }
    return out
  }

  const short = (list) => list.length <= 3 && list.every((o) => o.type === 'instanceof' || o.type === 'typeof' || (o.type === 'prop' && o.ops.length === 1 && short(o.ops)))
  const body = 'const _e=[]\n' + emit(ops, 'd', []) + 'return _e.length>0?_e:null\n'
  const own = defs.map((list, i) => list.length > 0 && !short(list) ? 'function r' + i + '(d,p,_e){\n' + emit(list, 'd', [{ v: 'p' }]) + '}\n' : '').join('')
  return { ctors, typeLists, body, defs: own }
}

// makeError with what depends only on the schema written once, when the walk
// is compiled, and not for each error.
function textOf(types) {
  const expected = types.join(' | ')
  return { expected, instanceof: 'expected instanceof ' + expected, typeof: 'expected typeof ' + expected }
}
function errorFrom(keyword, path, text) {
  return {
    keyword,
    instancePath: path,
    schemaPath: '',
    params: { expected: text.expected },
    message: keyword === 'instanceof' ? text.instanceof : text.typeof,
  }
}

function buildErrorsSource(compiled) {
  const { ctors, typeLists, body, defs } = errorsText(compiled)
  const head = ctors.map((_, i) => 'const c' + i + '=C[' + i + ']').join('\n') + '\n' +
    typeLists.map((_, i) => 'const t' + i + '=T[' + i + ']').join('\n')
  try {
    // eslint-disable-next-line no-new-func
    const make = new Function('C', 'T', 'mk', head + '\n' + defs + 'return function(d){' + body + '}')
    return make(ctors, typeLists.map(textOf), errorFrom)
  } catch {
    return null
  }
}

// Wrapping an entry point has to survive the validator installing its own
// compiled function on the instance, which it does on the first call and again
// when the full compile runs. An accessor keeps the wrapper in the slot and
// lets those assignments land in `impl` instead.
//
// Every entry point settles together, on the first use of any of them: the
// accessors come off, one probe call per entry point lets the validator finish
// swapping itself in, and then they go back on. Settling them one at a time
// would let the validator wrap a wrapper, and that recurses forever.
const ENTRIES = [
  ['validate', {}],
  ['isValidObject', {}],
  ['validateJSON', '{}'],
  ['isValidJSON', '{}'],
  ['validateAndParse', '{}'],
]

function installEntries(validator, make, shouldWrap, skip) {
  const slots = new Map()
  const state = { depth: 0, settled: false }

  // Read the descriptor rather than the method: the validator defines its
  // entry points as lazy accessors, and touching one here would build a stub
  // this wrapper does not need until something actually validates.
  const proto = Object.getPrototypeOf(validator)
  for (let i = 0; i < ENTRIES.length; i++) {
    const name = ENTRIES[i][0]
    if (skip && skip.has(name)) continue
    const own = Object.getOwnPropertyDescriptor(validator, name)
    // Up the whole chain: ata-validator/v2/verdict-core exports a subclass,
    // whose own prototype holds none of these, and no entry point was wrapped.
    let desc = own
    for (let p = proto; !desc && p; p = Object.getPrototypeOf(p)) desc = Object.getOwnPropertyDescriptor(p, name)
    if (!desc) continue
    const value = 'value' in desc ? desc.value : undefined
    if (value !== undefined && typeof value !== 'function') continue
    slots.set(name, { probe: ENTRIES[i][1], impl: value, call: null })
  }

  function define(name) {
    const slot = slots.get(name)
    Object.defineProperty(validator, name, {
      configurable: true,
      enumerable: true,
      get() {
        if (!state.settled) settle()
        return slot.call
      },
      set(fn) {
        slot.impl = fn
      },
    })
  }

  function settle() {
    state.settled = true
    for (const [name, slot] of slots) {
      delete validator[name]
      if (slot.impl !== undefined) validator[name] = slot.impl
    }
    for (const [name, slot] of slots) {
      try {
        validator[name](slot.probe)
      } catch {
        // Entry points that need the native addon throw when it is absent.
        // Wrap them anyway: calling one keeps throwing either way.
      }
      slot.impl = validator[name]
    }
    // A schema with nothing to check keeps the validator's own entry points,
    // installed as plain properties: no accessor, no wrapper, no cost.
    if (shouldWrap && !shouldWrap()) {
      for (const [name, slot] of slots) {
        delete validator[name]
        if (slot.impl !== undefined) validator[name] = slot.impl
        // The accessor that triggered this settle still returns `slot.call`
        // for the call in flight; hand it the plain implementation too.
        slot.call = slot.impl
      }
      return
    }
    for (const name of slots.keys()) {
      delete validator[name]
      define(name)
    }
  }

  for (const [name, slot] of slots) {
    // On the validator, not on the slot: the 2.0 entries of ata-validator
    // have plain methods that read `this`, where 1.x binds closures.
    const plain = (data) => slot.impl.call(validator, data)
    const wrapper = make(name, plain)
    slot.call = function (data) {
      // A nested call the validator makes into itself has already been through
      // the keywords; give it the plain implementation.
      if (state.depth > 0) return plain(data)
      state.depth++
      try {
        return wrapper(data)
      } finally {
        state.depth--
      }
    }
    define(name)
  }
}

// A failing value gets its errors built only if somebody asks. The validator
// itself answers `valid` without building a list, and a caller that stops
// there should not pay for one because a custom keyword also failed.
function KeywordResult(inner, data, collect) {
  this.valid = false
  this._inner = inner
  this._data = data
  this._collect = collect
  this._errors = null
}

Object.defineProperty(KeywordResult.prototype, 'errors', {
  configurable: true,
  get() {
    if (this._errors === null) {
      const errors = this._collect(this._data) || []
      const inner = this._inner
      this._errors = inner.valid ? errors : inner.errors.concat(errors)
    }
    return this._errors
  },
})

KeywordResult.prototype.toJSON = function () {
  return { valid: false, errors: this.errors }
}

// Raw shape for consumers that carry only message and path, mirroring the
// validator's own rejection: its raw list when it offers one, the keyword
// errors appended, no enrichment for anybody.
KeywordResult.prototype._ataRaw = function () {
  const inner = this._inner
  const kw = this._collect(this._data) || []
  if (inner.valid) return kw
  const raw = typeof inner._ataRaw === 'function' ? inner._ataRaw() : inner.errors
  return raw.concat(kw)
}

// The documents a $ref of the schema may reach, where the validator has any.
function documentsOf(validator) {
  const out = []
  const take = (from) => {
    if (from instanceof Map) out.push(...from.values())
    else if (Array.isArray(from)) out.push(...from)
    else if (from && typeof from === 'object') out.push(...Object.values(from))
  }
  take(validator._schemaMap)
  take(validator._options && validator._options.schemas)
  return out
}

// { check, errors } for a validator, or false where its schema has no custom
// keyword. The schema is read here, at the first use and not at wrap time: the
// validator normalizes it on first read, and a constructor registered between
// wrapping and the first call is seen.
function compileFor(validator) {
  const compiled = compileSchema(validator._schemaObj, documentsOf(validator))
  if (compiled.refused !== null) {
    // Thrown by every call that would have passed, not once: a caller that
    // catches the first error is not answered "valid" by the second call.
    const refuse = () => { throw new TypeError('@ata-project/keywords: ' + compiled.refused) }
    return { check: refuse, errors: refuse }
  }
  if (compiled.ops.length === 0) return false
  const errors = buildErrorsSource(compiled) || ((data) => {
    const out = []
    runOps(data, compiled.ops, '', out, compiled.defs)
    return out.length > 0 ? out : null
  })
  const check = buildSource(compiled) || buildCheck(compiled.ops, compiled.defs)
  check.woven = wovenOf(validator._schemaObj, compiled)
  return { check, errors }
}

// The whole wrapper, for a validator that takes the checks itself (ata-validator
// with _extendChecks) and has not compiled yet: one resolver, compiled on first
// use, and nothing installed on the instance.
function registerChecks(validator) {
  let compiled = null
  validator._extendChecks(() => {
    if (compiled === null) {
      compiled = compileFor(validator)
    }
    return compiled || null
  })
  return validator
}

function withKeywords(validator) {
  if (typeof validator._extendChecks === 'function' && !validator._initialized) return registerChecks(validator)

  // Nothing is compiled here. The schema walk, the generated check and the
  // constructor lookups all wait for the first entry point to be used, so
  // wrapping costs the accessors and no more, and a constructor registered
  // between wrapping and the first call is seen. A schema with no custom
  // keyword resolves to its plain entry points at that point, and pays
  // nothing per call after.
  let compiled = null // null: not yet; false: no custom keyword; else { check, errors }
  const compile = () => {
    if (compiled === null) compiled = compileFor(validator)
    return compiled
  }
  const keywordErrors = (data) => compile().errors(data)
  const check = (data) => compile().check(data)

  // The schema itself answers first. It rejects inside one compiled function
  // that stops at the first failing keyword, so a value it turns down never
  // pays for the custom keyword walk at all. When it accepts, the keyword
  // check runs as a boolean and only a failure builds errors. A value that
  // breaks both still reports both, so nothing surfaces later than it did.
  const wrappers = {
    validate: (inner) => (data) => {
      const res = inner(data)
      // A value the schema already turned down does not need the keyword walk
      // to know the answer, only to report it, and the result below runs that
      // walk when somebody reads the errors.
      if (res.valid && check(data)) return res
      return new KeywordResult(res, data, keywordErrors)
    },
    isValidObject: (inner) => (data) => inner(data) && check(data),
    // The JSON entry points take text, so the parsed value is what the
    // keywords have to see. Parsing happens only after the schema itself
    // accepts, which keeps the cost off the rejecting path.
    validateJSON: (inner) => (jsonStr) => {
      const res = inner(jsonStr)
      if (!res.valid) return res
      let data
      try { data = JSON.parse(jsonStr) } catch { return res }
      if (check(data)) return res
      const errors = keywordErrors(data)
      return errors ? { valid: false, errors } : res
    },
    isValidJSON: (inner) => (jsonStr) => {
      if (!inner(jsonStr)) return false
      let data
      try { data = JSON.parse(jsonStr) } catch { return true }
      return check(data)
    },
    validateAndParse: (inner) => (jsonStr) => {
      const res = inner(jsonStr)
      if (!res.valid) return res
      if (check(res.value)) return res
      const errors = keywordErrors(res.value)
      return errors ? { valid: false, value: res.value, errors } : res
    },
  }

  // A validator that can carry the check inside its own verdict method takes
  // it there: the check runs where the generated function would return true,
  // so a value the schema rejects costs exactly what it costs unwrapped, and
  // no accessor sits in front of the method. The resolver runs when the
  // validator binds the method, after it has normalized the schema, which is
  // the same moment the accessors below would have compiled the keywords.
  const skip = new Set()
  if (typeof validator._extendVerdict === 'function') {
    validator._extendVerdict(() => {
      const c = compile()
      return c === false ? null : c.check
    })
    skip.add('isValidObject')
  }
  // The entry points that report errors the same way, when the validator has
  // not compiled yet. It applies the check to validate() and to the three JSON
  // entry points itself, so none of them needs an accessor either. That
  // matters beyond the call it saves: redefining an accessor on the instance
  // puts the object into V8's dictionary mode, and every property read on it,
  // `validator.validate` included, becomes a hash lookup.
  if (typeof validator._extendValidate === 'function' && !validator._initialized) {
    validator._extendValidate(() => {
      const c = compile()
      return c === false ? null : { check: c.check, errors: keywordErrors }
    })
    for (const name of ['validate', 'validateJSON', 'isValidJSON', 'validateAndParse']) skip.add(name)
  }

  installEntries(validator, (name, inner) => wrappers[name](inner), () => compile() !== false, skip)

  // Tell ata's ahead-of-time emitters that this instance enforces checks its
  // schema does not carry. They build a module from the compiled schema alone,
  // so without this they would emit one that accepts what this validator
  // rejects, and nothing would say so. Lazy for the same reason the wrapping
  // is: reading it is what triggers the schema walk, and an emitter is the
  // only thing that reads it.
  Object.defineProperty(validator, '_externalChecks', {
    get: () => compile() !== false,
    configurable: true,
  })

  return validator
}

// allow users to add custom constructors
withKeywords.CONSTRUCTORS = CONSTRUCTORS

module.exports = { withKeywords, CONSTRUCTORS }
// For build.js, which hands the same text to a bundler plugin, and for the
// differential test that holds the two error walks together.
Object.defineProperty(module.exports, '_internals', { value: { compileSchema, runOps, buildCheck, buildSource, buildErrorsSource, checkText, errorsText, makeError, wovenOf }, enumerable: false })
