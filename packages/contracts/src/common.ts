/** JSON values accepted by CloudFn protocol payloads. */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
