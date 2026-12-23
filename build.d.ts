/** What a bundler plugin writes in place of `withKeywords()`; see build.js. */
export type KeywordSource =
  | { none: true }
  | { refused: string }
  | {
      /** `constructors[i]` is the global the text names `c<i>`. */
      constructors: string[]
      /** Function body over `d`: true where the keywords hold. */
      check: string
      /** The functions `check` calls, declared. */
      checkDefs: string
      /** Function body over `d`, `mk` and `t<i>`: the errors, or null. */
      errors: string
      /** The functions `errors` calls, declared; a scope apart from checkDefs. */
      errorsDefs: string
      /** `types[i]` is the list the error text names `t<i>`. */
      types: string[][]
    }

export declare function keywordSource(schema: unknown): KeywordSource
export declare function makeError(keyword: string, path: string, types: string[]): {
  keyword: string
  instancePath: string
  schemaPath: string
  params: { expected: string }
  message: string
}
