// Standard `format` checks for `SchemaCompiler`'s `formats` option. Separate from the main entry so a
// bundle that does not check formats does not carry them.

import type { FormatCheck } from './types.ts';

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const TIME = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[zZ]|([+-])(\d{2}):(\d{2}))$/;
const TIME_PART = 'T(?:\\d+H(?:\\d+M(?:\\d+S)?)?|\\d+M(?:\\d+S)?|\\d+S)';
const DURATION = new RegExp(
  `^P(?:\\d+W|(?:\\d+Y(?:\\d+M(?:\\d+D)?)?|\\d+M(?:\\d+D)?|\\d+D)(?:${TIME_PART})?|${TIME_PART})$`,
);
const LABEL = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?$/;
const LOCAL_PART = /^[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[A-Za-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/;
const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const QUOTED_LOCAL = /^"(?:[^"\\\r\n]|\\[\x20-\x7e])*"$/;
const IPV6_TAG = /^IPv6:/i;
const RELATIVE_JSON_POINTER = /^(?:0|[1-9]\d*)(?:#|(?:\/(?:[^~/]|~[01])*)*)$/;

// RFC 3986 URI and relative-reference grammar, structurally (an IPv4-looking reg-name is allowed).
const UNRESERVED = 'A-Za-z0-9\\-._~';
const SUB_DELIMS = "!$&'()*+,;=";
const PCT = '%[0-9A-Fa-f]{2}';
const PCHAR = `(?:[${UNRESERVED}${SUB_DELIMS}:@]|${PCT})`;
const SEGMENT = `${PCHAR}*`;
const SEGMENT_NZ = `${PCHAR}+`;
const SEGMENT_NZ_NC = `(?:[${UNRESERVED}${SUB_DELIMS}@]|${PCT})+`;
const USERINFO = `(?:[${UNRESERVED}${SUB_DELIMS}:]|${PCT})*`;
const REG_NAME = `(?:[${UNRESERVED}${SUB_DELIMS}]|${PCT})*`;
const AUTHORITY = `(?:${USERINFO}@)?(?:\\[([^\\]]*)\\]|${REG_NAME})(?::\\d*)?`;
const QUERY = `(?:${PCHAR}|[/?])*`;
const TAIL = `(?:\\?${QUERY})?(?:#${QUERY})?`;
const ABSOLUTE_PATH = `/(?:${SEGMENT_NZ}(?:/${SEGMENT})*)?`;
const URI_PATTERN = new RegExp(
  `^[A-Za-z][A-Za-z0-9+.-]*:(?://${AUTHORITY}(?:/${SEGMENT})*|${ABSOLUTE_PATH}|${SEGMENT_NZ}(?:/${SEGMENT})*|)${TAIL}$`,
);
const RELATIVE_PATTERN = new RegExp(
  `^(?://${AUTHORITY}(?:/${SEGMENT})*|${ABSOLUTE_PATH}|${SEGMENT_NZ_NC}(?:/${SEGMENT})*|)${TAIL}$`,
);
const IP_FUTURE = new RegExp(`^v[0-9A-Fa-f]+\\.[${UNRESERVED}${SUB_DELIMS}:]+$`);
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const JSON_POINTER = /^(?:\/(?:[^~/]|~[01])*)*$/;

function daysIn(year: number, month: number): number {
  if (month === 2) return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28;
  return [4, 6, 9, 11].includes(month) ? 30 : 31;
}

/** RFC 3339 `full-date`. */
export const date: FormatCheck = (value) => {
  const m = DATE.exec(value);
  if (!m) return false;
  const month = Number(m[2]);
  const day = Number(m[3]);
  return month >= 1 && month <= 12 && day >= 1 && day <= daysIn(Number(m[1]), month);
};

/** RFC 3339 `full-time`: a time with a required offset. A leap second (`:60`) is accepted. */
export const time: FormatCheck = (value) => {
  const m = TIME.exec(value);
  if (!m) return false;
  const [hour, minute, second] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const [offsetHour, offsetMinute] = [Number(m[5] ?? 0), Number(m[6] ?? 0)];
  if (hour > 23 || minute > 59 || second > 60 || offsetHour > 23 || offsetMinute > 59) return false;
  if (second < 60) return true;
  // A leap second is only ever 23:59:60 in UTC.
  const sign = m[4] === '-' ? -1 : 1;
  const utc =
    (((hour * 60 + minute - sign * (offsetHour * 60 + offsetMinute)) % 1440) + 1440) % 1440;
  return utc === 23 * 60 + 59;
};

/** RFC 3339 `date-time`. */
export const dateTime: FormatCheck = (value) => {
  const t = value.search(/[Tt]/);
  return t === 10 && date(value.slice(0, t)) && time(value.slice(t + 1));
};

/** ISO 8601 duration, as JSON Schema 2020-12 defines it (weeks stand alone). */
export const duration: FormatCheck = (value) => DURATION.test(value);

/** RFC 1123 hostname: dot-separated labels of letters, digits and inner hyphens, at most 253 characters. */
export const hostname: FormatCheck = (value) =>
  value.length > 0 && value.length <= 253 && value.split('.').every((label) => LABEL.test(label));

/**
 * An RFC 5321 mailbox: a dot-atom or quoted local part, `@`, and a hostname or an address literal
 * (`[192.0.2.1]`, `[IPv6:2001:db8::1]`).
 */
export const email: FormatCheck = (value) => {
  if (value.length > 254) return false;
  const at = value.lastIndexOf('@');
  if (at < 1) return false;
  const local = value.slice(0, at);
  const domain = value.slice(at + 1);
  if (!(local.length <= 64 && (LOCAL_PART.test(local) || QUOTED_LOCAL.test(local)))) return false;
  if (domain.startsWith('[') && domain.endsWith(']')) {
    const literal = domain.slice(1, -1);
    return IPV6_TAG.test(literal) ? ipv6(literal.slice(5)) : ipv4(literal);
  }
  return hostname(domain);
};

/** A dotted-quad IPv4 address without leading zeros. */
export const ipv4: FormatCheck = (value) => IPV4.test(value);

/** An IPv6 address (RFC 4291), checked by the platform URL parser. Zone identifiers are rejected. */
export const ipv6: FormatCheck = (value) =>
  value.includes(':') && /^[0-9A-Fa-f:.]+$/.test(value) && URL.canParse(`http://[${value}]/`);

function ipLiteralOk(match: RegExpExecArray): boolean {
  const literal = match[1];
  return literal === undefined || ipv6(literal) || IP_FUTURE.test(literal);
}

/** An absolute URI by the RFC 3986 grammar. */
export const uri: FormatCheck = (value) => {
  const match = URI_PATTERN.exec(value);
  return match !== null && ipLiteralOk(match);
};

/** A URI or a relative reference by the RFC 3986 grammar. */
export const uriReference: FormatCheck = (value) => {
  if (uri(value)) return true;
  const match = RELATIVE_PATTERN.exec(value);
  return match !== null && ipLiteralOk(match);
};

/** A UUID in its hyphenated form, any version. */
export const uuid: FormatCheck = (value) => UUID.test(value);

/** An ECMAScript regular expression valid with the `u` flag. */
export const regex: FormatCheck = (value) => {
  try {
    new RegExp(value, 'u');
    return true;
  } catch {
    return false;
  }
};

/** An RFC 6901 JSON Pointer. */
export const jsonPointer: FormatCheck = (value) => JSON_POINTER.test(value);

/** A relative JSON Pointer (draft-handrews-relative-json-pointer). */
export const relativeJsonPointer: FormatCheck = (value) => RELATIVE_JSON_POINTER.test(value);

/** The standard formats by their JSON Schema names, for `new SchemaCompiler({ formats: standardFormats })`. */
export const standardFormats: Readonly<Record<string, FormatCheck>> = Object.freeze({
  date,
  time,
  'date-time': dateTime,
  duration,
  hostname,
  email,
  ipv4,
  ipv6,
  uri,
  'uri-reference': uriReference,
  uuid,
  regex,
  'json-pointer': jsonPointer,
  'relative-json-pointer': relativeJsonPointer,
});
