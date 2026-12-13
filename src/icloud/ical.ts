/**
 * RFC 5545 iCalendar parser and writer for iCloud CalDAV events.
 *
 * Handles line folding/unfolding, quoted property parameters, text escaping,
 * VTIMEZONE offset fallbacks, DURATION arithmetic, attendees/PARTSTAT,
 * reminders (VALARM), recurrence overrides (RECURRENCE-ID / EXDATE), and
 * lossless updates that keep unknown Apple/CalDAV properties intact.
 */
import ICAL from "ical.js";
import { atOffset, inZone, shiftTime, type EventInput } from "../google/calendar.js";

export interface ICalParamMap {
  [name: string]: string[];
}

export interface ICalProperty {
  name: string;
  params: ICalParamMap;
  value: string;
  /** Original raw unfolded line, preserved verbatim when unmodified. */
  raw?: string;
}

export interface ICalComponent {
  type: string;
  properties: ICalProperty[];
  children: ICalComponent[];
}

const MAX_DESCRIPTION_CHARS = 8000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const ISO_DT =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;
const ICAL_DATE = /^(\d{4})(\d{2})(\d{2})$/;
const ICAL_DT = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z)?$/;

/** Common Windows / legacy TZID names seen in Outlook/Exchange invites. */
const WINDOWS_ZONES: Record<string, string> = {
  "taipei standard time": "Asia/Taipei",
  "china standard time": "Asia/Shanghai",
  "tokyo standard time": "Asia/Tokyo",
  "korea standard time": "Asia/Seoul",
  "singapore standard time": "Asia/Singapore",
  "pacific standard time": "America/Los_Angeles",
  "mountain standard time": "America/Denver",
  "central standard time": "America/Chicago",
  "eastern standard time": "America/New_York",
  "gmt standard time": "Europe/London",
  "w. europe standard time": "Europe/Berlin",
  "central europe standard time": "Europe/Budapest",
  "aus eastern standard time": "Australia/Sydney",
  "india standard time": "Asia/Kolkata",
  utc: "UTC",
  gmt: "UTC",
};

/** Unfold RFC 5545 lines (CRLF/LF followed by a single space or horizontal tab). */
export function unfoldICal(text: string): string[] {
  return text
    .replace(/\r\n[ \t]/g, "")
    .replace(/\n[ \t]/g, "")
    .split(/\r?\n/)
    .filter((line) => line.length > 0);
}

/** Fold one RFC 5545 content line at 75 octets using CRLF + single space. */
export function foldICalLine(line: string): string {
  const encoder = new TextEncoder();
  const parts: string[] = [];
  let current = "";
  let size = 0;
  for (const char of line) {
    const bytes = encoder.encode(char).length;
    const limit = parts.length ? 74 : 75;
    if (size + bytes > limit) {
      parts.push(current);
      current = "";
      size = 0;
    }
    current += char;
    size += bytes;
  }
  parts.push(current);
  return parts.join("\r\n ");
}

export function escapeICalText(text: string): string {
  return text
    .replace(/\\/g, "\\\\")
    .replace(/\r?\n/g, "\\n")
    .replace(/,/g, "\\,")
    .replace(/;/g, "\\;");
}

export function unescapeICalText(text: string): string {
  return text.replace(/\\(.)/g, (_, ch: string) => (ch === "n" || ch === "N" ? "\n" : ch));
}

/** Parse one unfolded RFC 5545 content line, respecting quoted parameter values. */
export function parseICalLine(line: string): ICalProperty | null {
  let inQuotes = false;
  let colon = -1;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ":" && !inQuotes) {
      colon = i;
      break;
    }
  }
  if (colon <= 0) return null;
  const head = line.slice(0, colon);
  const value = line.slice(colon + 1);

  const segments: string[] = [];
  let start = 0;
  inQuotes = false;
  for (let i = 0; i < head.length; i++) {
    const ch = head[i];
    if (ch === '"') inQuotes = !inQuotes;
    else if (ch === ";" && !inQuotes) {
      segments.push(head.slice(start, i));
      start = i + 1;
    }
  }
  segments.push(head.slice(start));

  const name = segments[0].trim().toUpperCase();
  if (!name) return null;
  const params: ICalParamMap = {};
  for (const rawParam of segments.slice(1)) {
    const eq = rawParam.indexOf("=");
    if (eq <= 0) continue;
    const key = rawParam.slice(0, eq).trim().toUpperCase();
    const rawVal = rawParam.slice(eq + 1);
    const values: string[] = [];
    let cur = "";
    let quoted = false;
    for (let i = 0; i < rawVal.length; i++) {
      const ch = rawVal[i];
      if (ch === '"') quoted = !quoted;
      else if (ch === "," && !quoted) {
        values.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    values.push(cur);
    params[key] = [...(params[key] ?? []), ...values];
  }
  return { name, params, value, raw: line };
}

/** Parse a VCALENDAR document into a component tree. */
export function parseICal(text: string): ICalComponent[] {
  const roots: ICalComponent[] = [];
  const stack: ICalComponent[] = [];
  for (const line of unfoldICal(text)) {
    const prop = parseICalLine(line);
    if (!prop) continue;
    if (prop.name === "BEGIN") {
      const component: ICalComponent = {
        type: prop.value.trim().toUpperCase(),
        properties: [],
        children: [],
      };
      const parent = stack.at(-1);
      if (parent) parent.children.push(component);
      else roots.push(component);
      stack.push(component);
    } else if (prop.name === "END") {
      const type = prop.value.trim().toUpperCase();
      while (stack.length) {
        const popped = stack.pop();
        if (popped?.type === type) break;
      }
    } else {
      stack.at(-1)?.properties.push(prop);
    }
  }
  return roots;
}

function serializeParamValue(value: string): string {
  const cleaned = value.replace(/[\r\n"]/g, " ");
  return /[:;,]/.test(cleaned) ? `"${cleaned}"` : cleaned;
}

export function formatICalProperty(prop: ICalProperty): string {
  if (prop.raw !== undefined) return prop.raw;
  const params = Object.entries(prop.params)
    .filter(([, values]) => values.length > 0)
    .map(([key, values]) => `;${key}=${values.map(serializeParamValue).join(",")}`)
    .join("");
  return `${prop.name}${params}:${prop.value}`;
}

export function serializeICal(component: ICalComponent): string {
  const lines: string[] = [];
  const emit = (node: ICalComponent) => {
    lines.push(`BEGIN:${node.type}`);
    for (const prop of node.properties) lines.push(formatICalProperty(prop));
    for (const child of node.children) emit(child);
    lines.push(`END:${node.type}`);
  };
  emit(component);
  return lines.map(foldICalLine).join("\r\n") + "\r\n";
}

export function getProp(comp: ICalComponent, name: string): ICalProperty | undefined {
  return comp.properties.find((p) => p.name === name);
}

export function getProps(comp: ICalComponent, name: string): ICalProperty[] {
  return comp.properties.filter((p) => p.name === name);
}

export function param(prop: ICalProperty | undefined, name: string): string | undefined {
  return prop?.params[name.toUpperCase()]?.[0];
}

export function setProp(
  comp: ICalComponent,
  name: string,
  value: string | undefined,
  params: ICalParamMap = {}
): void {
  const upper = name.toUpperCase();
  const idx = comp.properties.findIndex((p) => p.name === upper);
  if (value === undefined) {
    if (idx !== -1) comp.properties.splice(idx, 1);
    return;
  }
  const next: ICalProperty = { name: upper, params, value };
  if (idx !== -1) comp.properties[idx] = next;
  else comp.properties.push(next);
}

export function removeProps(comp: ICalComponent, name: string): void {
  const upper = name.toUpperCase();
  comp.properties = comp.properties.filter((p) => p.name !== upper);
}

/** Extract an IANA zone from a raw TZID string (handling quotes, /prefix, and Windows names). */
export function normalizeTimeZone(tzid: string | undefined): string | undefined {
  if (!tzid) return undefined;
  const trimmed = tzid.trim().replace(/^"|"$/g, "");
  if (!trimmed) return undefined;
  const mapped = WINDOWS_ZONES[trimmed.toLowerCase()];
  if (mapped) return mapped;
  // Some Apple/Mozilla TZIDs look like "/apple.com/20200101_1/Asia/Taipei"
  const candidate = trimmed.startsWith("/") ? trimmed.replace(/^\/[^/]+\/[^/]+\//, "") : trimmed;
  if (isValidIanaZone(candidate)) return candidate;
  if (isValidIanaZone(trimmed)) return trimmed;
  return undefined;
}

function isValidIanaZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

type ZoneOffsets = Map<string, number | InstanceType<typeof ICAL.Timezone>>;

// Prefer the runtime's IANA rules. For custom zones use the supplied observances.
function vtimezoneOffsets(vcal: ICalComponent): ZoneOffsets {
  const map: ZoneOffsets = new Map();
  for (const child of vcal.children) {
    if (child.type !== "VTIMEZONE") continue;
    const tzid = getProp(child, "TZID")?.value.trim();
    if (!tzid || normalizeTimeZone(tzid)) continue;
    if (child.children.some((c) => getProp(c, "DTSTART"))) {
      map.set(tzid, new ICAL.Timezone(ICAL.Component.fromString(serializeICal(child))));
      continue;
    }
    const sub =
      child.children.find((c) => c.type === "STANDARD") ??
      child.children.find((c) => c.type === "DAYLIGHT");
    const rawOffset = sub && getProp(sub, "TZOFFSETTO")?.value.trim();
    const match = rawOffset && /^([+-])(\d{2})(\d{2})/.exec(rawOffset);
    if (match) {
      const minutes = (match[1] === "-" ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3]));
      map.set(tzid, minutes);
    }
  }
  return map;
}

const formatters = new Map<string, Intl.DateTimeFormat>();
/** Minutes `timeZone` is ahead of UTC at `ms`. */
function zoneOffsetMinutes(ms: number, timeZone: string): number {
  const date = new Date(ms);
  const formatter =
    formatters.get(timeZone) ??
    new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  formatters.set(timeZone, formatter);
  const parts = formatter.formatToParts(date);
  const part = (type: string) => Number(parts.find((item) => item.type === type)?.value);
  const wall = Date.UTC(
    part("year"),
    part("month") - 1,
    part("day"),
    part("hour"),
    part("minute"),
    part("second")
  );
  return Math.round((wall - Math.floor(ms / 1000) * 1000) / 60000);
}

export function midnight(date: string, zone: string | undefined, offset: number) {
  const [y, m, d] = date.split("-").map(Number);
  return zone ? zonedWallToUtcMs(y, m, d, 0, 0, 0, zone) : Date.UTC(y, m - 1, d) - offset * 60000;
}

function tzOffset(minutes: number) {
  return atOffset(0, minutes).slice(-6).replace(":", "");
}

/** Explicit observances in local time immediately before each transition. */
export function zoneComponent(
  tzid: string,
  from: number,
  to: number,
  fixedOffset?: number
): ICalComponent {
  const zone = normalizeTimeZone(tzid);
  if (!zone && fixedOffset === undefined) throw new Error(`Unknown time zone "${tzid}".`);
  const offset = (ms: number) => (zone ? zoneOffsetMinutes(ms, zone) : fixedOffset!);
  let previous = offset(from);
  const result: ICalComponent = { type: "VTIMEZONE", properties: [], children: [] };
  setProp(result, "TZID", tzid);
  function add(type: string, start: string, next: number) {
    const child: ICalComponent = { type, properties: [], children: [] };
    setProp(child, "DTSTART", start);
    setProp(child, "TZOFFSETFROM", tzOffset(previous));
    setProp(child, "TZOFFSETTO", tzOffset(next));
    result.children.push(child);
    previous = next;
  }
  add("STANDARD", "19700101T000000", previous);
  if (!zone) return result;
  for (let cursor = from; cursor < to;) {
    const end = Math.min(to, cursor + 7 * 86400000);
    const next = offset(end);
    if (next !== previous) {
      let lo = Math.floor(cursor / 1000),
        hi = Math.ceil(end / 1000);
      while (hi - lo > 1) {
        const mid = Math.floor((lo + hi) / 2);
        if (offset(mid * 1000) === previous) lo = mid;
        else hi = mid;
      }
      add(
        next > previous ? "DAYLIGHT" : "STANDARD",
        formatICalUtc(hi * 1000 + previous * 60000).slice(0, -1),
        next
      );
    }
    cursor = end;
  }
  return result;
}

function serializeEventCalendar(vcal: ICalComponent) {
  const existing = new Set(
    vcal.children.filter((c) => c.type === "VTIMEZONE").map((c) => getProp(c, "TZID")?.value)
  );
  for (const event of vcal.children.filter((c) => c.type === "VEVENT")) {
    for (const prop of event.properties) {
      const id = param(prop, "TZID");
      if (!id || existing.has(id) || !normalizeTimeZone(id)) continue;
      const year = Number(prop.value.slice(0, 4));
      if (!year) continue;
      // Bound transition generation for open-ended rules and far-future UNTIL sentinels.
      const rule = getProp(event, "RRULE")?.value;
      const until = rule && /(?:^|;)UNTIL=(\d{4})/.exec(rule)?.[1];
      const lastYear = Math.max(
        year,
        Number(getProp(event, "DTEND")?.value.slice(0, 4) ?? year),
        Number(until ?? (rule ? year + 5 : year))
      );
      vcal.children.push(
        zoneComponent(
          id,
          Date.UTC(year - 1, 0, 1),
          Date.UTC(Math.min(lastYear, year + 10) + 1, 0, 1)
        )
      );
      existing.add(id);
    }
  }
  return serializeICal(vcal);
}

/** Convert a wall-clock time in an IANA zone to UTC epoch milliseconds. */
function zonedWallToUtcMs(
  y: number,
  mo: number,
  d: number,
  h: number,
  mi: number,
  s: number,
  timeZone: string
): number {
  const guess = Date.UTC(y, mo - 1, d, h, mi, s);
  const off1 = zoneOffsetMinutes(guess, timeZone);
  const adjusted = guess - off1 * 60000;
  const off2 = zoneOffsetMinutes(adjusted, timeZone);
  return off1 === off2 ? adjusted : guess - off2 * 60000;
}

/** Parse an RFC 5545 DURATION value such as PT1H30M, P1D, -PT15M into milliseconds. */
export function parseDurationMs(value: string): number | undefined {
  const match = /^([+-])?P(?:(\d+)W|(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?)$/.exec(
    value.trim()
  );
  if (!match) return undefined;
  const sign = match[1] === "-" ? -1 : 1;
  const weeks = Number(match[2] ?? 0);
  const days = Number(match[3] ?? 0) + weeks * 7;
  const hours = Number(match[4] ?? 0);
  const mins = Number(match[5] ?? 0);
  const secs = Number(match[6] ?? 0);
  return sign * ((((days * 24 + hours) * 60 + mins) * 60 + secs) * 1000);
}

export interface ParsedICalTime {
  allDay: boolean;
  /** YYYY-MM-DD for all-day, or ISO 8601 date-time with offset for timed events. */
  iso: string;
  /** Epoch ms (for all-day: midnight UTC of that date). */
  ms: number;
  timeZone?: string;
}

/** Parse a DTSTART/DTEND/RECURRENCE-ID property into an ISO time and epoch ms. */
export function parseICalTime(
  prop: ICalProperty,
  options: {
    displayZone?: string;
    calendarZone?: string;
    vtzOffsets?: ZoneOffsets;
  } = {}
): ParsedICalTime | undefined {
  const value = prop.value.trim();
  const valueType = param(prop, "VALUE")?.toUpperCase();
  const dateMatch = ICAL_DATE.exec(value);
  if (valueType === "DATE" || dateMatch) {
    if (!dateMatch) return undefined;
    const iso = `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}`;
    return { allDay: true, iso, ms: Date.parse(`${iso}T00:00:00Z`) };
  }
  const dtMatch = ICAL_DT.exec(value);
  if (!dtMatch) return undefined;
  const [, y, mo, d, h, mi, s, zulu] = dtMatch;
  const rawTzid = param(prop, "TZID");
  const normalizedTzid = normalizeTimeZone(rawTzid);
  const targetZone =
    normalizeTimeZone(options.displayZone) ??
    normalizedTzid ??
    normalizeTimeZone(options.calendarZone);

  if (zulu) {
    const ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s);
    const utcIso = new Date(ms).toISOString().replace(/\.000Z$/, "Z");
    const iso = targetZone ? (inZone(utcIso, targetZone) ?? utcIso) : utcIso;
    return { allDay: false, iso, ms, timeZone: targetZone };
  }

  if (normalizedTzid) {
    const ms = zonedWallToUtcMs(+y, +mo, +d, +h, +mi, +s, normalizedTzid);
    const utcIso = new Date(ms).toISOString().replace(/\.000Z$/, "Z");
    const zone = normalizeTimeZone(options.displayZone) ?? normalizedTzid;
    const iso = inZone(utcIso, zone) ?? utcIso;
    return { allDay: false, iso, ms, timeZone: normalizedTzid };
  }

  if (rawTzid && options.vtzOffsets?.has(rawTzid)) {
    const custom = options.vtzOffsets.get(rawTzid)!;
    const offset =
      typeof custom === "number"
        ? custom
        : custom.utcOffset(
            ICAL.Time.fromJSDate(new Date(Date.UTC(+y, +mo - 1, +d, +h, +mi, +s)), true)
          ) / 60;
    const ms = Date.UTC(+y, +mo - 1, +d, +h, +mi, +s) - offset * 60000;
    const iso = targetZone
      ? (inZone(new Date(ms).toISOString(), targetZone) ?? atOffset(ms, offset))
      : atOffset(ms, offset);
    return { allDay: false, iso, ms, timeZone: targetZone };
  }

  // Floating time (no Z and no recognized TZID): interpret in calendar/display zone or UTC.
  const floatZone = normalizeTimeZone(options.calendarZone) ?? targetZone ?? "UTC";
  const ms = zonedWallToUtcMs(+y, +mo, +d, +h, +mi, +s, floatZone);
  const utcIso = new Date(ms).toISOString().replace(/\.000Z$/, "Z");
  const iso = inZone(utcIso, targetZone ?? floatZone) ?? utcIso;
  return { allDay: false, iso, ms, timeZone: floatZone };
}

/** Extract an email address from a mailto: URI (or bare address). */
export function mailtoAddress(value: string): string | undefined {
  const cleaned = value
    .trim()
    .replace(/^mailto:/i, "")
    .trim();
  return cleaned.includes("@") ? cleaned : undefined;
}

const PARTSTAT_TO_GOOGLE: Record<string, string> = {
  ACCEPTED: "accepted",
  DECLINED: "declined",
  TENTATIVE: "tentative",
  "NEEDS-ACTION": "needsAction",
};

const GOOGLE_TO_PARTSTAT: Record<"accepted" | "declined" | "tentative", string> = {
  accepted: "ACCEPTED",
  declined: "DECLINED",
  tentative: "TENTATIVE",
};

const STATUS_TO_GOOGLE: Record<string, string> = {
  CONFIRMED: "confirmed",
  TENTATIVE: "tentative",
  CANCELLED: "cancelled",
};

const CLASS_TO_GOOGLE: Record<string, string> = {
  PUBLIC: "public",
  PRIVATE: "private",
  CONFIDENTIAL: "confidential",
};

/** Encode an event ID segment so it never contains `/` (required by comms `event:` ids). */
export function encodeEventSegment(value: string): string {
  return value.replace(/%/g, "%25").replace(/\//g, "%2F");
}

/** Decode an event ID segment encoded by `encodeEventSegment`. */
export function decodeEventSegment(value: string): string {
  return value.replace(/%2F/gi, "/").replace(/%25/g, "%");
}

/** Split an iCloud eventId into its UID and optional RECURRENCE-ID occurrence suffix. */
export function splitOccurrenceId(eventId: string): { uid: string; recurrenceId?: string } {
  const match = /^(.+)_(\d{8}(?:T\d{6}Z?)?)$/.exec(eventId);
  if (!match) return { uid: decodeEventSegment(eventId) };
  return { uid: decodeEventSegment(match[1]), recurrenceId: match[2] };
}

/** Extract a VTIMEZONE TZID from a CalDAV calendar-timezone property body. */
export function extractCalendarTimeZone(xmlOrIcs: string | undefined): string | undefined {
  if (!xmlOrIcs) return undefined;
  const parsed = parseICal(xmlOrIcs);
  for (const vcal of parsed) {
    for (const tz of vcal.children) {
      if (tz.type !== "VTIMEZONE") continue;
      const tzid = normalizeTimeZone(getProp(tz, "TZID")?.value);
      if (tzid) return tzid;
    }
  }
  const match = /TZID:([^\r\n]+)/i.exec(xmlOrIcs);
  return normalizeTimeZone(match?.[1]);
}

export interface ICloudEventView {
  account: string;
  calendarId: string;
  id: string;
  status: string;
  summary: string;
  description?: string;
  descriptionTruncated?: boolean;
  privateNote?: string;
  location?: string;
  start?: string;
  end?: string;
  allDay: boolean;
  timeZone?: string;
  htmlLink?: string;
  organizer?: string;
  attendees?: Array<{
    email: string;
    displayName?: string;
    responseStatus?: string;
    optional?: boolean;
    organizer?: boolean;
    self?: boolean;
  }>;
  myResponseStatus?: string;
  meetLink?: string;
  recurringEventId?: string;
  recurrence?: string[];
  visibility?: string;
  showAs: "free" | "busy";
  eventType?: string;
}

function eventEnd(
  vevent: ICalComponent,
  dtStartProp: ICalProperty,
  start: ParsedICalTime,
  vtzOffsets: ZoneOffsets,
  options: { calendarZone?: string; displayZone?: string }
) {
  const dtEndProp = getProp(vevent, "DTEND");
  let end = dtEndProp
    ? parseICalTime(dtEndProp, {
        displayZone: options.displayZone,
        calendarZone: options.calendarZone,
        vtzOffsets,
      })
    : undefined;
  if (!end) {
    const durProp = getProp(vevent, "DURATION");
    const durMs = durProp ? parseDurationMs(durProp.value) : undefined;
    if (start.allDay) {
      const days = durMs !== undefined ? Math.max(1, Math.round(durMs / 86_400_000)) : 1;
      const iso = shiftTime(start.iso, { days });
      end = { allDay: true, iso, ms: Date.parse(`${iso}T00:00:00Z`) };
    } else if (durMs !== undefined) {
      // Nominal weeks/days advance the local date before adding elapsed hours.
      const nominal = /^([+-]?)P(\d+)([DW])/.exec(durProp!.value);
      let endMs = start.ms + durMs;
      if (nominal) {
        const days =
          Number(nominal[2]) * (nominal[3] === "W" ? 7 : 1) * (nominal[1] === "-" ? -1 : 1);
        const date = dtStartProp.value.slice(0, 8).replace(ICAL_DATE, "$1-$2-$3");
        const value = shiftTime(date, { days }).replace(/-/g, "") + dtStartProp.value.slice(8);
        const advanced = parseICalTime(
          { ...dtStartProp, value },
          { calendarZone: options.calendarZone, vtzOffsets }
        )!;
        endMs = advanced.ms + durMs - days * 86400000;
      }
      const utcIso = new Date(endMs).toISOString().replace(/\.000Z$/, "Z");
      const zone =
        normalizeTimeZone(options.displayZone) ??
        start.timeZone ??
        normalizeTimeZone(options.calendarZone);
      const iso = zone ? (inZone(utcIso, zone) ?? utcIso) : utcIso;
      end = { allDay: false, iso, ms: endMs, timeZone: start.timeZone };
    } else {
      end = { ...start };
    }
  }

  return end;
}

/** Convert a parsed VEVENT inside a VCALENDAR into the connector's compact event view. */
export function veventToView(
  account: string,
  calendarId: string,
  vevent: ICalComponent,
  vcal: ICalComponent,
  options: {
    displayZone?: string;
    calendarZone?: string;
    occurrenceId?: string;
    selfAddresses?: Set<string>;
    privateNote?: string;
  } = {}
): ICloudEventView | undefined {
  const rawUid = getProp(vevent, "UID")?.value.trim();
  if (!rawUid) return undefined;
  const vtzOffsets = vtimezoneOffsets(vcal);
  const dtStartProp = getProp(vevent, "DTSTART");
  const start = dtStartProp
    ? parseICalTime(dtStartProp, {
        displayZone: options.displayZone,
        calendarZone: options.calendarZone,
        vtzOffsets,
      })
    : undefined;
  if (!start) return undefined;

  const end = eventEnd(vevent, dtStartProp!, start, vtzOffsets, options);
  const recurrenceIdProp = getProp(vevent, "RECURRENCE-ID");
  const encodedUid = encodeEventSegment(rawUid);
  let id = encodedUid;
  let recurringEventId: string | undefined;
  if (recurrenceIdProp) {
    const ridRaw = recurrenceIdProp.value.trim();
    id = options.occurrenceId ?? `${encodedUid}_${ridRaw}`;
    recurringEventId = encodedUid;
  }

  const rawSummary = getProp(vevent, "SUMMARY")?.value;
  const summary = rawSummary !== undefined ? unescapeICalText(rawSummary) : "(no title)";
  const rawDescription = getProp(vevent, "DESCRIPTION")?.value;
  const description = rawDescription ? unescapeICalText(rawDescription) : undefined;
  const rawLocation = getProp(vevent, "LOCATION")?.value;
  const location = rawLocation ? unescapeICalText(rawLocation) : undefined;

  const organizerProp = getProp(vevent, "ORGANIZER");
  const organizer = organizerProp ? mailtoAddress(organizerProp.value) : undefined;
  const selfSet = options.selfAddresses ?? new Set<string>();

  const attendeeProps = getProps(vevent, "ATTENDEE");
  const attendees = attendeeProps.length
    ? attendeeProps
        .map((prop) => {
          const email = mailtoAddress(prop.value);
          if (!email) return undefined;
          const displayName = param(prop, "CN");
          const partstat = param(prop, "PARTSTAT")?.toUpperCase();
          const role = param(prop, "ROLE")?.toUpperCase();
          const isOrg = organizer !== undefined && email.toLowerCase() === organizer.toLowerCase();
          const isSelf = selfSet.has(email.toLowerCase());
          return {
            email,
            ...(displayName && { displayName }),
            responseStatus: (partstat && PARTSTAT_TO_GOOGLE[partstat]) ?? "needsAction",
            ...(role === "OPT-PARTICIPANT" && { optional: true }),
            ...(isOrg && { organizer: true }),
            ...(isSelf && { self: true }),
          };
        })
        .filter((a): a is NonNullable<typeof a> => a !== undefined)
    : undefined;

  const selfAttendee = attendees?.find((a) => a.self);
  const statusRaw = getProp(vevent, "STATUS")?.value.trim().toUpperCase();
  const status = (statusRaw && STATUS_TO_GOOGLE[statusRaw]) ?? "confirmed";
  const classRaw = getProp(vevent, "CLASS")?.value.trim().toUpperCase();
  const visibility = classRaw ? CLASS_TO_GOOGLE[classRaw] : undefined;
  const transpRaw = getProp(vevent, "TRANSP")?.value.trim().toUpperCase();
  const showAs: "free" | "busy" =
    transpRaw === "TRANSPARENT" || (!transpRaw && start.allDay) ? "free" : "busy";

  const recurrenceLines = [
    ...getProps(vevent, "RRULE"),
    ...getProps(vevent, "RDATE"),
    ...getProps(vevent, "EXDATE"),
  ].map((p) => formatICalProperty({ ...p, raw: undefined }));

  const url = getProp(vevent, "URL")?.value.trim() || undefined;
  const privateNote = options.privateNote?.trim() || undefined;

  return {
    account,
    calendarId,
    id,
    status,
    summary,
    ...(description && {
      description: description.slice(0, MAX_DESCRIPTION_CHARS),
      ...(description.length > MAX_DESCRIPTION_CHARS && { descriptionTruncated: true }),
    }),
    ...(privateNote && { privateNote }),
    location,
    start: start.iso,
    end: end.iso,
    allDay: start.allDay,
    timeZone: start.timeZone,
    htmlLink: url,
    organizer,
    attendees,
    myResponseStatus: selfAttendee?.responseStatus,
    meetLink: undefined,
    recurringEventId,
    recurrence: recurrenceLines.length ? recurrenceLines : undefined,
    visibility,
    showAs,
    eventType: "default",
  };
}

/** Format a UTC Date as RFC 5545 YYYYMMDDTHHMMSSZ. */
export function formatICalUtc(ms: number): string {
  const iso = new Date(ms).toISOString();
  return `${iso.slice(0, 4)}${iso.slice(5, 7)}${iso.slice(8, 10)}T${iso.slice(11, 13)}${iso.slice(14, 16)}${iso.slice(17, 19)}Z`;
}

/** Convert an ISO date or date-time input into an iCalendar DTSTART/DTEND property. */
export function buildTimeProp(
  name: "DTSTART" | "DTEND",
  value: string,
  timeZone?: string
): ICalProperty {
  if (DATE_ONLY.test(value)) {
    return { name, params: { VALUE: ["DATE"] }, value: value.replace(/-/g, "") };
  }
  const match = ISO_DT.exec(value);
  if (!match) {
    throw new Error(
      `"${value}" is not YYYY-MM-DD or an ISO date-time such as 2026-10-08T14:00:00+08:00.`
    );
  }
  const [, y, mo, d, h, mi, s, offset] = match;
  if (!offset && !timeZone) {
    throw new Error(
      `"${value}" has no UTC offset; add one or give timeZone (an IANA name such as Asia/Taipei).`
    );
  }
  if (timeZone) {
    const zone = normalizeTimeZone(timeZone);
    if (!zone) throw new Error(`Unknown IANA timeZone "${timeZone}".`);
    if (offset) {
      // Convert instant into wall-clock of `zone` so TZID matches the instant.
      const ms = Date.parse(value);
      const local = inZone(new Date(ms).toISOString(), zone);
      const localMatch = local && ISO_DT.exec(local);
      if (localMatch) {
        return {
          name,
          params: { TZID: [zone] },
          value: `${localMatch[1]}${localMatch[2]}${localMatch[3]}T${localMatch[4]}${localMatch[5]}${localMatch[6] ?? "00"}`,
        };
      }
    }
    return {
      name,
      params: { TZID: [zone] },
      value: `${y}${mo}${d}T${h}${mi}${s ?? "00"}`,
    };
  }
  // Has explicit offset, no IANA timeZone: store exact UTC instant.
  const ms = Date.parse(value);
  return { name, params: {}, value: formatICalUtc(ms) };
}

function buildAttendeeProp(
  email: string,
  opts: { optional?: boolean; partstat?: string; cn?: string } = {}
): ICalProperty {
  const params: ICalParamMap = {
    ROLE: [opts.optional ? "OPT-PARTICIPANT" : "REQ-PARTICIPANT"],
    PARTSTAT: [opts.partstat ?? "NEEDS-ACTION"],
    RSVP: ["TRUE"],
  };
  if (opts.cn) params.CN = [opts.cn];
  return { name: "ATTENDEE", params, value: `mailto:${email}` };
}

function buildAlarmComponent(minutes: number): ICalComponent {
  return {
    type: "VALARM",
    properties: [
      { name: "ACTION", params: {}, value: "DISPLAY" },
      { name: "TRIGGER", params: {}, value: minutes === 0 ? "PT0S" : `-PT${minutes}M` },
      { name: "DESCRIPTION", params: {}, value: "Reminder" },
    ],
    children: [],
  };
}

/** Build a brand-new VCALENDAR string for a new event. */
export function buildNewEventICal(
  uid: string,
  input: EventInput,
  options: { organizerEmail?: string; nowMs?: number } = {}
): string {
  if (!input.start) throw new Error("Give a start.");
  if (input.addGoogleMeet) {
    throw new Error("Google Meet links can only be added to Google Calendar events.");
  }
  const allDay = DATE_ONLY.test(input.start);
  let end = input.end;
  if (!end) {
    end = allDay ? shiftTime(input.start, { days: 1 }) : shiftTime(input.start, { minutes: 60 });
  } else if (allDay && DATE_ONLY.test(end) && end <= input.start) {
    end = shiftTime(input.start, { days: 1 });
  }
  if (DATE_ONLY.test(end) !== allDay) {
    throw new Error("Give start and end in the same form: both YYYY-MM-DD, or both date-times.");
  }

  const nowMs = options.nowMs ?? Date.now();
  const stamp = formatICalUtc(nowMs);
  const props: ICalProperty[] = [
    { name: "UID", params: {}, value: uid },
    { name: "DTSTAMP", params: {}, value: stamp },
    { name: "CREATED", params: {}, value: stamp },
    { name: "LAST-MODIFIED", params: {}, value: stamp },
    { name: "SEQUENCE", params: {}, value: "0" },
    { name: "SUMMARY", params: {}, value: escapeICalText(input.summary ?? "") },
    buildTimeProp("DTSTART", input.start, input.timeZone),
    buildTimeProp("DTEND", end, input.timeZone),
  ];

  if (input.description) {
    props.push({ name: "DESCRIPTION", params: {}, value: escapeICalText(input.description) });
  }
  if (input.location) {
    props.push({ name: "LOCATION", params: {}, value: escapeICalText(input.location) });
  }
  if (input.visibility && input.visibility !== "default") {
    props.push({ name: "CLASS", params: {}, value: input.visibility.toUpperCase() });
  }
  if (input.showAs) {
    props.push({
      name: "TRANSP",
      params: {},
      value: input.showAs === "free" ? "TRANSPARENT" : "OPAQUE",
    });
  } else if (allDay) {
    props.push({ name: "TRANSP", params: {}, value: "TRANSPARENT" });
  }
  if (input.recurrence?.length) {
    for (const line of input.recurrence) {
      const parsed = parseICalLine(line);
      if (parsed) props.push({ ...parsed, raw: undefined });
    }
  }
  const required = input.attendees ?? [];
  const optional = input.optionalAttendees ?? [];
  if (required.length || optional.length) {
    if (options.organizerEmail) {
      props.push({ name: "ORGANIZER", params: {}, value: `mailto:${options.organizerEmail}` });
    }
    for (const email of required) props.push(buildAttendeeProp(email));
    for (const email of optional) props.push(buildAttendeeProp(email, { optional: true }));
  }

  const children: ICalComponent[] = [];
  if (input.reminderMinutes !== undefined) {
    for (const minutes of input.reminderMinutes) children.push(buildAlarmComponent(minutes));
  }

  const vcal: ICalComponent = {
    type: "VCALENDAR",
    properties: [
      { name: "VERSION", params: {}, value: "2.0" },
      { name: "PRODID", params: {}, value: "-//mail-calendar-mcp//iCloud CalDAV//EN" },
      { name: "CALSCALE", params: {}, value: "GREGORIAN" },
    ],
    children: [{ type: "VEVENT", properties: props, children }],
  };
  return serializeEventCalendar(vcal);
}

function inMasterBasis(ms: number, basis: ICalProperty, zones: ZoneOffsets, calendarZone?: string) {
  if (ICAL_DATE.test(basis.value))
    return { value: formatICalUtc(ms).slice(0, 8), params: { VALUE: ["DATE"] } as ICalParamMap };
  if (basis.value.endsWith("Z")) return { value: formatICalUtc(ms), params: {} as ICalParamMap };
  const tzid = param(basis, "TZID");
  const zone = normalizeTimeZone(tzid ?? calendarZone);
  const custom = tzid ? zones.get(tzid) : undefined;
  let offset = 0;
  if (zone) offset = zoneOffsetMinutes(ms, zone);
  else if (typeof custom === "number") offset = custom;
  else if (custom)
    offset = ICAL.Time.fromJSDate(new Date(ms), true).convertToZone(custom).utcOffset() / 60;
  else if (tzid) throw new Error(`Cannot resolve TZID ${tzid}.`);
  return {
    value: formatICalUtc(ms + offset * 60000).slice(0, -1),
    params: (tzid ? { TZID: [tzid] } : {}) as ICalParamMap,
  };
}

function occurrenceTime(
  value: string,
  basis: ICalProperty,
  vtzOffsets: ZoneOffsets,
  calendarZone?: string
) {
  const time = parseICalTime(
    { name: "RECURRENCE-ID", value, params: value.endsWith("Z") ? {} : basis.params },
    { calendarZone, vtzOffsets }
  );
  if (!time || time.allDay !== ICAL_DATE.test(basis.value))
    throw new Error("Occurrence ID does not match DTSTART.");
  return time;
}

/** Resolve an occurrence by instant, materializing a detached copy for reads and writes. */
export function findTargetVEvent(
  vcal: ICalComponent,
  recurrenceId?: string,
  calendarZone?: string
): { vevent: ICalComponent; isOverride: boolean } | undefined {
  const events = vcal.children.filter((c) => c.type === "VEVENT");
  const master = events.find((c) => !getProp(c, "RECURRENCE-ID"));
  if (!recurrenceId) return master ? { vevent: master, isOverride: false } : undefined;
  const basis = master
    ? getProp(master, "DTSTART")
    : events[0] && getProp(events[0], "RECURRENCE-ID");
  if (!basis) return undefined;
  const vtzOffsets = vtimezoneOffsets(vcal);
  const requested = occurrenceTime(recurrenceId, basis, vtzOffsets, calendarZone);
  const exact = events.find((c) => {
    const rid = getProp(c, "RECURRENCE-ID");
    const t = rid && parseICalTime(rid, { calendarZone, vtzOffsets });
    return t && t.allDay === requested.allDay && t.ms === requested.ms;
  });
  if (exact) return { vevent: exact, isOverride: true };
  if (!master || !(getProp(master, "RRULE") || getProp(master, "RDATE")))
    throw new Error("No recurring master for this occurrence.");
  const override = structuredClone(master);
  for (const name of ["RRULE", "RDATE", "EXDATE"]) removeProps(override, name);
  const rid = inMasterBasis(requested.ms, basis, vtzOffsets, calendarZone);
  setProp(override, "RECURRENCE-ID", rid.value, rid.params);
  setProp(override, "DTSTART", rid.value, rid.params);
  if (getProp(master, "DTEND")) {
    const start = parseICalTime(basis, { calendarZone, vtzOffsets })!;
    const end = eventEnd(master, basis, start, vtzOffsets, { calendarZone });
    const next = inMasterBasis(requested.ms + end.ms - start.ms, basis, vtzOffsets, calendarZone);
    setProp(override, "DTEND", next.value, next.params);
  }
  vcal.children.push(override);
  return { vevent: override, isOverride: true };
}

/**
 * Apply partial updates to a VCALENDAR, preserving untouched properties and VALARMs.
 * When `recurrenceId` targets a recurring occurrence without an existing override VEVENT,
 * creates a new override VEVENT cloned from the master.
 */
export function updateEventICal(
  existingIcs: string,
  input: EventInput & { addAttendees?: string[]; removeAttendees?: string[] },
  options: {
    recurrenceId?: string;
    calendarZone?: string;
    organizerEmail?: string;
    nowMs?: number;
  } = {}
): string {
  if (input.addGoogleMeet) {
    throw new Error("Google Meet links can only be added to Google Calendar events.");
  }
  const roots = parseICal(existingIcs);
  const vcal = roots.find((c) => c.type === "VCALENDAR");
  if (!vcal) throw new Error("Calendar event data is not a valid VCALENDAR.");

  const found = findTargetVEvent(vcal, options.recurrenceId, options.calendarZone);
  if (!found) throw new Error("Calendar event data contains no VEVENT.");

  const target = found.vevent;
  const vtzOffsets = vtimezoneOffsets(vcal);
  const currentStartProp = getProp(target, "DTSTART");
  const currentStart =
    currentStartProp &&
    parseICalTime(currentStartProp, { calendarZone: options.calendarZone, vtzOffsets });
  const currentEnd =
    currentStart && eventEnd(target, currentStartProp!, currentStart, vtzOffsets, options);

  if (input.summary !== undefined) {
    setProp(target, "SUMMARY", escapeICalText(input.summary));
  }
  if (input.description !== undefined) {
    setProp(
      target,
      "DESCRIPTION",
      input.description ? escapeICalText(input.description) : undefined
    );
  }
  if (input.location !== undefined) {
    setProp(target, "LOCATION", input.location ? escapeICalText(input.location) : undefined);
  }

  if (input.start) {
    const allDay = DATE_ONLY.test(input.start);
    let end = input.end;
    if (!end) {
      const length =
        currentStart && currentEnd && currentStart.allDay === allDay
          ? currentEnd.ms - currentStart.ms
          : 0;
      end = allDay
        ? shiftTime(input.start, { days: Math.max(1, Math.round(length / 86_400_000)) })
        : shiftTime(input.start, { minutes: length > 0 ? Math.round(length / 60_000) : 60 });
    } else if (allDay && DATE_ONLY.test(end) && end <= input.start) {
      end = shiftTime(input.start, { days: 1 });
    }
    if (DATE_ONLY.test(end) !== allDay) {
      throw new Error("Give start and end in the same form: both YYYY-MM-DD, or both date-times.");
    }
    const zone = input.timeZone ?? normalizeTimeZone(param(currentStartProp, "TZID"));
    const startProp = buildTimeProp("DTSTART", input.start, zone);

    setProp(target, "DTSTART", startProp.value, startProp.params);
    if (input.end || currentStart?.allDay !== allDay || !getProp(target, "DURATION")) {
      const endProp = buildTimeProp("DTEND", end, zone);
      setProp(target, "DTEND", endProp.value, endProp.params);
      removeProps(target, "DURATION");
    }
  } else if (input.end) {
    if (currentStart && DATE_ONLY.test(input.end) !== currentStart.allDay) {
      throw new Error(
        "To switch between all day and a time, give start as well as end, both in the new form."
      );
    }
    const endProp = buildTimeProp("DTEND", input.end, input.timeZone ?? currentEnd?.timeZone);
    setProp(target, "DTEND", endProp.value, endProp.params);
    removeProps(target, "DURATION");
  }

  if (input.visibility) {
    setProp(
      target,
      "CLASS",
      input.visibility === "default" ? undefined : input.visibility.toUpperCase()
    );
  }
  if (input.showAs) {
    setProp(target, "TRANSP", input.showAs === "free" ? "TRANSPARENT" : "OPAQUE");
  }
  if (input.recurrence !== undefined) {
    removeProps(target, "RRULE");
    removeProps(target, "RDATE");
    removeProps(target, "EXDATE");
    for (const line of input.recurrence) {
      const parsed = parseICalLine(line);
      if (parsed) target.properties.push({ ...parsed, raw: undefined });
    }
  }
  if (input.reminderMinutes !== undefined) {
    target.children = target.children.filter((c) => c.type !== "VALARM");
    for (const minutes of input.reminderMinutes) {
      target.children.push(buildAlarmComponent(minutes));
    }
  }

  const editingAttendees =
    input.attendees !== undefined ||
    input.optionalAttendees !== undefined ||
    Boolean(input.addAttendees?.length) ||
    Boolean(input.removeAttendees?.length);
  if (editingAttendees) {
    const existingProps = getProps(target, "ATTENDEE");
    const byEmail = new Map<string, ICalProperty>();
    for (const prop of existingProps) {
      const email = mailtoAddress(prop.value)?.toLowerCase();
      if (email) byEmail.set(email, prop);
    }
    let nextList: ICalProperty[];
    if (input.attendees !== undefined || input.optionalAttendees !== undefined) {
      nextList = [];
      for (const email of input.attendees ?? []) {
        const prev = byEmail.get(email.toLowerCase());
        if (prev) {
          const params = { ...prev.params, ROLE: ["REQ-PARTICIPANT"] };
          nextList.push({ name: "ATTENDEE", params, value: prev.value });
        } else {
          nextList.push(buildAttendeeProp(email));
        }
      }
      for (const email of input.optionalAttendees ?? []) {
        const prev = byEmail.get(email.toLowerCase());
        if (prev) {
          const params = { ...prev.params, ROLE: ["OPT-PARTICIPANT"] };
          nextList.push({ name: "ATTENDEE", params, value: prev.value });
        } else {
          nextList.push(buildAttendeeProp(email, { optional: true }));
        }
      }
    } else {
      nextList = [...existingProps];
    }
    if (input.removeAttendees?.length) {
      const removed = new Set(input.removeAttendees.map((e) => e.toLowerCase()));
      nextList = nextList.filter((prop) => {
        const email = mailtoAddress(prop.value)?.toLowerCase();
        return !email || !removed.has(email);
      });
    }
    if (input.addAttendees?.length) {
      const known = new Set(
        nextList.map((prop) => mailtoAddress(prop.value)?.toLowerCase()).filter(Boolean)
      );
      for (const email of input.addAttendees) {
        if (!known.has(email.toLowerCase())) {
          nextList.push(buildAttendeeProp(email));
          known.add(email.toLowerCase());
        }
      }
    }
    removeProps(target, "ATTENDEE");
    if (nextList.length && !getProp(target, "ORGANIZER") && options.organizerEmail) {
      setProp(target, "ORGANIZER", `mailto:${options.organizerEmail}`);
    }
    target.properties.push(...nextList);
  }

  const stamp = formatICalUtc(options.nowMs ?? Date.now());
  setProp(target, "DTSTAMP", stamp);
  setProp(target, "LAST-MODIFIED", stamp);
  const seq = Number(getProp(target, "SEQUENCE")?.value ?? "0");
  setProp(target, "SEQUENCE", String(Number.isFinite(seq) ? seq + 1 : 1));

  return serializeEventCalendar(vcal);
}

/** Add an EXDATE (and remove any override VEVENT) to delete a single recurring occurrence. */
export function excludeOccurrenceICal(
  existingIcs: string,
  recurrenceId: string,
  nowMs = Date.now(),
  calendarZone?: string
): string {
  const roots = parseICal(existingIcs);
  const vcal = roots.find((c) => c.type === "VCALENDAR");
  if (!vcal) throw new Error("Calendar event data is not a valid VCALENDAR.");
  const master = vcal.children.find((c) => c.type === "VEVENT" && !getProp(c, "RECURRENCE-ID"));
  if (!master) throw new Error("Cannot exclude an occurrence without a master recurring event.");
  const found = findTargetVEvent(vcal, recurrenceId, calendarZone)!;
  vcal.children = vcal.children.filter((c) => c !== found.vevent);
  const basis = getProp(master, "DTSTART")!;
  const zones = vtimezoneOffsets(vcal);
  const time = occurrenceTime(recurrenceId, basis, zones, calendarZone);
  master.properties.push({ name: "EXDATE", ...inMasterBasis(time.ms, basis, zones, calendarZone) });
  const stamp = formatICalUtc(nowMs);
  setProp(master, "DTSTAMP", stamp);
  setProp(master, "LAST-MODIFIED", stamp);
  return serializeEventCalendar(vcal);
}

/** Update the owner's ATTENDEE PARTSTAT on a VEVENT. */
export function respondEventICal(
  existingIcs: string,
  selfAddresses: Set<string>,
  response: "accepted" | "declined" | "tentative",
  options: { recurrenceId?: string; calendarZone?: string; comment?: string; nowMs?: number } = {}
): string {
  const roots = parseICal(existingIcs);
  const vcal = roots.find((c) => c.type === "VCALENDAR");
  if (!vcal) throw new Error("Calendar event data is not a valid VCALENDAR.");
  const found = findTargetVEvent(vcal, options.recurrenceId, options.calendarZone);
  if (!found) throw new Error("Calendar event data contains no VEVENT.");
  const target = found.vevent;

  let matched = false;
  for (const prop of target.properties) {
    if (prop.name !== "ATTENDEE") continue;
    const email = mailtoAddress(prop.value)?.toLowerCase();
    if (!email || !selfAddresses.has(email)) continue;
    prop.params = { ...prop.params, PARTSTAT: [GOOGLE_TO_PARTSTAT[response]] };
    delete prop.params["X-APPLE-NEEDS-REPLY"];
    prop.raw = undefined;
    matched = true;
    break;
  }
  if (!matched) {
    throw new Error("iCloud is not an invited attendee of this event.");
  }
  if (options.comment !== undefined) {
    setProp(target, "COMMENT", options.comment ? escapeICalText(options.comment) : undefined);
  }
  const stamp = formatICalUtc(options.nowMs ?? Date.now());
  setProp(target, "DTSTAMP", stamp);
  setProp(target, "LAST-MODIFIED", stamp);
  return serializeEventCalendar(vcal);
}
