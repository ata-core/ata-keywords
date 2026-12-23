# ata-keywords

Custom keywords for [ata-validator](https://github.com/ata-core/ata-validator). Adds `instanceof` and `typeof` checks that are not part of the JSON Schema spec.

Similar to [ajv-keywords](https://github.com/ajv-validator/ajv-keywords) for ajv.

## Install

```bash
npm install @ata-project/keywords
```

## Usage

```js
const { Validator } = require('ata-validator')
const { withKeywords } = require('@ata-project/keywords')

const v = withKeywords(new Validator({
  type: 'object',
  properties: {
    createdAt: { instanceof: 'Date' },
    pattern: { instanceof: 'RegExp' },
    name: { type: 'string' },
  },
  required: ['name']
}))

v.validate({ name: 'Mert', createdAt: new Date() })
// { valid: true, errors: [] }

v.validate({ name: 'Mert', createdAt: 'not a date' })
// { valid: false, errors: [...] }
```

## When the work happens

`withKeywords()` compiles nothing at the time it is called. The schema walk, the generated check and the constructor lookups run on the first use of any entry point, so wrapping a validator costs a few accessors and about a microsecond; a constructor added to `withKeywords.CONSTRUCTORS` after wrapping and before the first call is used. A schema with no custom keyword settles to the validator's own entry points on that first call and pays nothing per call after.

## Ahead-of-time compilation

`instanceof` and `typeof` have no JSON Schema spelling, so `ata build` and
`toStandaloneModule()` cannot carry them: a standalone module is generated from
the schema alone. A wrapped validator therefore refuses to compile rather than
emitting a module that accepts what the validator rejects.

```
toStandaloneModule: this validator enforces checks that are not in its schema,
so a standalone module would be weaker than the validator it came from.
```

`@ata-project/unplugin` can write both keywords into a page. It takes their
text from `@ata-project/keywords/build`:

```js
const { keywordSource } = require('@ata-project/keywords/build')

keywordSource({ properties: { at: { instanceof: 'Date' } } })
// { constructors: ['Date'], types: [['Date']], check, checkDefs, errors, errorsDefs }
```

It answers `{ none: true }` for a schema without them, and `{ refused: '...' }`
for `Buffer`, a constructor added to `CONSTRUCTORS` or replaced there, and a
place the runtime refuses. Then `withKeywords()` has to stay.

Compile the validator before wrapping it if the extra checks are not needed on
that path. Older ata versions emitted the weaker module without saying so, so
this needs ata-validator 1.20.0 or newer to be reported.

## Supported keywords

### instanceof

Checks `data instanceof Constructor`. Supported constructors:

`Object`, `Array`, `Function`, `Number`, `String`, `Date`, `RegExp`, `Promise`, `Map`, `Set`, `WeakMap`, `WeakSet`, `Buffer`, `Uint8Array`, `ArrayBuffer`

Can be a string or array of strings:

```js
{ instanceof: 'Date' }
{ instanceof: ['Date', 'String'] }
```

### typeof

Checks `typeof data`. Supported values:

`undefined`, `string`, `number`, `object`, `function`, `boolean`, `symbol`, `bigint`

```js
{ typeof: 'function' }
{ typeof: ['string', 'number'] }
```

### Nested and array schemas

`instanceof` and `typeof` are checked where the schema needs that part to hold
for the value to be valid: `properties`, `items`, `prefixItems`,
`additionalProperties`, `dependentSchemas`, `allOf`, and a `$ref` written as a
pointer in the same schema (`#/$defs/date`), recursive ones included.

```js
const v = withKeywords(new Validator({
  type: 'object',
  properties: {
    images: {
      type: 'array',
      items: { properties: { takenAt: { instanceof: 'Date' } } }
    }
  }
}))

v.validate({ images: [{ takenAt: new Date() }] })   // valid
v.validate({ images: [{ takenAt: 'nope' }] })        // invalid, path /images/0/takenAt
```

### Where they are refused

Under `anyOf`, `oneOf`, `not`, `if`/`then`/`else`, `contains`,
`patternProperties` (and `additionalProperties` beside it), `propertyNames` and
the `unevaluated` keywords, whether the value passes depends on which part of
the schema holds. This package does not decide that. A schema with
`instanceof` or `typeof` there throws a TypeError that names the place, on
every call that would have passed the value. The same goes for a keyword that
may stand behind a `$ref` this package does not follow (an `$anchor`, an `$id`,
another document) and for a name `CONSTRUCTORS` does not have.

Up to 0.3.4 all of these were accepted without the check, and so was a keyword
under `$ref`, `allOf`, `additionalProperties` or `dependentSchemas`.

### Which calls are checked

The custom keywords run on every entry point that reports validity, not only
`validate()`: `isValidObject()`, `validateJSON()`, `isValidJSON()`,
`validateAndParse()` and the Standard Schema interface all apply them.

The JSON entry points check the parsed value, so `instanceof` on JSON text
rejects: parsed JSON holds plain objects, never class instances. Use `typeof`
for constraints that JSON input can satisfy.

### What it costs

The schema itself answers first, inside its own compiled function, so a value
the schema turns down never pays for the custom keyword walk. When the schema
accepts, the keywords run as one generated function that allocates nothing and
reads only the properties they constrain; where code generation is blocked, a
tree of closures answers identically. Errors are built only once a value has
already failed, and a value that breaks both the schema and a custom keyword
reports both.

On the schema from the schema-benchmarks product case, which carries fifteen
`instanceof: 'Date'` checks across nested objects and arrays, wrapping a
validator costs about 6 us at construction, and nothing is compiled until the
first call. Validating a value the schema accepts costs up to 25 ns more than
the bare validator, and validating one it rejects costs about 9 ns more.
Measured on an M-series Mac with Node 25.

### Custom constructors

```js
const { withKeywords, CONSTRUCTORS } = require('@ata-project/keywords')

class MyClass {}
CONSTRUCTORS.MyClass = MyClass

const v = withKeywords(new Validator({
  type: 'object',
  properties: {
    instance: { instanceof: 'MyClass' }
  }
}))

v.validate({ instance: new MyClass() }) // valid
```

## License

MIT
