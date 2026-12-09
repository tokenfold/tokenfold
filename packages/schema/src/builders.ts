// Schema builders: functions that return plain JSON Schema objects carrying, at the type level only,
// the type of the values they accept. `Static<typeof schema>` is that type. The objects are ordinary
// data: they serialize with JSON.stringify and compile like any other schema.

declare const STATIC: unique symbol;

/** A JSON Schema object whose valid values have type `T`. The type is a compile-time brand only. */
export type Schema<T = unknown> = { readonly [keyword: string]: unknown } & {
  readonly [STATIC]?: T;
};

/** The type of the values a schema accepts: what a builder recorded, else `unknown`. */
export type Static<S> = S extends { readonly [STATIC]?: infer T }
  ? unknown extends T
    ? unknown
    : T
  : unknown;

/** Annotations every builder accepts. They describe a schema and never change what it accepts. */
export interface Annotations<T = unknown> {
  readonly title?: string;
  readonly description?: string;
  readonly examples?: readonly T[];
  readonly deprecated?: boolean;
  /** A default, for tools and forms. Validation never inserts it. */
  readonly default?: T;
}

export interface StringOptions extends Annotations<string> {
  /** Shortest length, in Unicode code points. */
  readonly minLength?: number;
  /** Longest length, in Unicode code points. */
  readonly maxLength?: number;
  readonly pattern?: string;
  readonly format?: string;
}

export interface NumberOptions extends Annotations<number> {
  readonly minimum?: number;
  readonly maximum?: number;
  readonly exclusiveMinimum?: number;
  readonly exclusiveMaximum?: number;
  readonly multipleOf?: number;
}

export interface ArrayOptions<T> extends Annotations<T[]> {
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
}

export interface ObjectOptions<T> extends Annotations<T> {
  /** Allow properties that are not declared. Defaults to false: the object is closed. */
  readonly open?: boolean;
}

/** A property of `s.object` that may be omitted. Create one with `s.optional`. */
export class Optional<S extends Schema = Schema> {
  readonly schema: S;

  constructor(schema: S) {
    this.schema = schema;
  }
}

/** The properties of `s.object`: a schema or an optional schema per name. */
export type Shape = { readonly [name: string]: Schema | Optional };

type Simplify<T> = { [K in keyof T]: T[K] } & {};

/** The value type of an `s.object` schema. */
export type StaticObject<P extends Shape> = Simplify<
  { -readonly [K in keyof P as P[K] extends Optional ? never : K]: Static<P[K]> } & {
    -readonly [K in keyof P as P[K] extends Optional ? K : never]?: P[K] extends Optional<infer S>
      ? Static<S>
      : never;
  }
>;

type Primitive = string | number | boolean | null;

/** The schema builders. Import as `s` and write `s.object({ name: s.string() })`. */
export interface SchemaBuilders {
  string(options?: StringOptions): Schema<string>;
  number(options?: NumberOptions): Schema<number>;
  integer(options?: NumberOptions): Schema<number>;
  boolean(options?: Annotations<boolean>): Schema<boolean>;
  null(options?: Annotations<null>): Schema<null>;
  /** Any value. */
  unknown(options?: Annotations): Schema<unknown>;
  /** Exactly `value`. */
  literal<const V extends Primitive>(value: V, options?: Annotations<V>): Schema<V>;
  /** One of `values`. */
  enum<const V extends readonly Primitive[]>(
    values: V,
    options?: Annotations<V[number]>,
  ): Schema<V[number]>;
  array<T>(items: Schema<T>, options?: ArrayOptions<T>): Schema<T[]>;
  /** A fixed-length array whose items match `items` in order. */
  tuple<const S extends readonly Schema[]>(
    items: S,
    options?: Annotations,
  ): Schema<{ -readonly [K in keyof S]: Static<S[K]> }>;
  /** An object with any string keys whose values match `value`. */
  record<T>(value: Schema<T>, options?: Annotations<Record<string, T>>): Schema<Record<string, T>>;
  /** An object with the given properties, each required unless wrapped in `s.optional`. Closed unless `open`. */
  object<const P extends Shape>(
    properties: P,
    options?: ObjectOptions<StaticObject<P>>,
  ): Schema<StaticObject<P>>;
  /** Marks an `s.object` property as optional. */
  optional<S extends Schema>(schema: S): Optional<S>;
  /** `schema` or `null`. */
  nullable<T>(schema: Schema<T>, options?: Annotations<T | null>): Schema<T | null>;
  /**
   * Any of `schemas`. A union of objects tagged by an `s.literal` property is checked by the tag: only
   * the branch it selects runs, and its issues are the ones reported.
   */
  union<const S extends readonly Schema[]>(...schemas: S): Schema<Static<S[number]>>;
  /**
   * A schema that contains itself. TypeScript cannot infer a recursive type, so give `T`:
   * `s.recursive<Tree>('Tree', (tree) => s.object({ name: s.string(), children: s.array(tree) }))`.
   * `id` becomes the schema's `$id`, so it must be unique within one schema.
   */
  recursive<T>(id: string, build: (self: Schema<T>) => Schema<T>): Schema<T>;
  /** `schema` typed as accepting `T`, for schemas the builders cannot express. Nothing checks the claim. */
  unsafe<T>(schema?: Schema): Schema<T>;
}

export const s: SchemaBuilders = {
  string: (options = {}) => ({ type: 'string', ...options }),
  number: (options = {}) => ({ type: 'number', ...options }),
  integer: (options = {}) => ({ type: 'integer', ...options }),
  boolean: (options = {}) => ({ type: 'boolean', ...options }),
  null: (options = {}) => ({ type: 'null', ...options }),
  unknown: (options = {}) => ({ ...options }),
  literal: (value, options = {}) => ({ const: value, ...options }),
  enum: (values, options = {}) => ({ enum: values, ...options }),
  array: (items, options = {}) => ({ type: 'array', items, ...options }),
  tuple: (items, options = {}) => ({
    type: 'array',
    prefixItems: items,
    items: false,
    minItems: items.length,
    ...options,
  }),
  record: (value, options = {}) => ({ type: 'object', additionalProperties: value, ...options }),
  object: (properties, options = {}) => {
    const { open, ...annotations } = options;
    const required: string[] = [];
    const props = Object.fromEntries(
      Object.entries(properties).map(([name, property]) => {
        if (property instanceof Optional) return [name, property.schema] as const;
        required.push(name);
        return [name, property] as const;
      }),
    );
    return {
      type: 'object',
      properties: props,
      ...(required.length > 0 ? { required } : {}),
      ...(open === true ? {} : { additionalProperties: false }),
      ...annotations,
    };
  },
  optional: (schema) => new Optional(schema),
  nullable: (schema, options = {}) => ({ anyOf: [schema, { type: 'null' }], ...options }),
  union: (...schemas) => ({ anyOf: schemas }),
  recursive: (id, build) => ({ ...build({ $ref: id }), $id: id }),
  unsafe: <T>(schema: Schema = {}) => schema as Schema<T>,
};
