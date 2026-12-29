// Type-level mirror of the JSON Schema subset used by the tools. Infer
// validated inputs from the published specs rather than maintaining two lists.
export interface Properties {
  [name: string]: Rule;
}
export type Rule = {description?: string} & (
  | {type: 'string' | readonly ['string','null']; minLength?: number; maxLength?: number;
     pattern?: string; enum?: readonly string[]}
  | {type: 'integer'; minimum: number; maximum: number}
  | {type: 'boolean'; default?: boolean}
  | {type: 'array'; items: Rule; minItems?: number; maxItems?: number; uniqueItems?: boolean}
  | {type: 'object'; properties: Properties; required: readonly string[]; additionalProperties: false}
);
export type ToolSpec = readonly [
  name: string, description: string, properties?: Properties,
  required?: readonly string[], destructive?: boolean
];

type Value<R extends Rule> =
  R extends {type: 'boolean'} ? boolean :
  R extends {type: 'integer'} ? number :
  R extends {type: 'array'; items: infer Item extends Rule} ? Value<Item>[] :
  R extends {type: 'object'; properties: infer P extends Properties; required: infer K extends readonly string[]} ? ToolInput<P,K> :
  R extends {type: readonly ['string','null']} ? string | null :
  R extends {enum: readonly (infer Choice)[]} ? Choice : string;

export type ToolInput<P extends Properties, K extends readonly string[] = []> = {
  [Key in keyof P & K[number]]: Value<P[Key]>
} & {
  [Key in Exclude<keyof P,K[number]>]?: Value<P[Key]>
};
type SpecArgs<S extends ToolSpec> = S extends readonly [string,string,infer P extends Properties,...unknown[]]
  ? ToolInput<P, S[3] extends readonly string[] ? S[3] : []>
  : Record<never,never>;

export type ToolArgs<S extends readonly ToolSpec[], N extends S[number][0]> =
  SpecArgs<Extract<S[number], {0:N}>>;
export type ToolRequest<S extends readonly ToolSpec[]> = {
  [N in S[number][0]]: {name:N; args:ToolArgs<S,N>}
}[S[number][0]];
