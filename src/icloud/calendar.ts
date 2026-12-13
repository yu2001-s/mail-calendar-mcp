/**
 * The owner's iCloud Calendars over CalDAV (https://caldav.icloud.com/), using
 * the same Apple ID and app-specific password as iCloud IMAP and Contacts.
 *
 * Discovery (principal -> calendar-home-set + calendar-user-address-set) and
 * private notes (kept server-side in KV so they are never transmitted in iTIP
 * invitations) are stored in Workers KV; the calendar list is cached in memory.
 */
import {
  offsetOf,
  type CalendarEntry,
  type EventInput,
  type SendUpdates,
} from "../google/calendar.js";
import {
  buildNewEventICal,
  decodeEventSegment,
  encodeEventSegment,
  excludeOccurrenceICal,
  extractCalendarTimeZone,
  findTargetVEvent,
  formatICalUtc,
  getProp,
  getProps,
  midnight,
  zoneComponent,
  serializeICal,
  setProp,
  mailtoAddress,
  parseICal,
  respondEventICal,
  splitOccurrenceId,
  updateEventICal,
  veventToView,
  type ICloudEventView,
} from "./ical.js";

const ROOT = "https://caldav.icloud.com/";
const HOME_KEY_PREFIX = "caldav:home:v1:";
const NOTES_KEY = "caldav:notes:v1";
const CALENDAR_LIST_TTL_MS = 10 * 60 * 1000;
const NOTES_CACHE_TTL_MS = 60 * 1000;
const TIMEOUT_MS = 20_000;
/** Default span when listEvents is called without timeMax (RFC 4791 expand needs both bounds). */
const DEFAULT_SPAN_MS = 365 * 86_400_000;

interface KvLike {
  get(key: string): Promise<string | null>;
  put(key: string, value: string): Promise<void>;
  delete?(key: string): Promise<void>;
}

export interface ICloudCalendarOptions {
  /** Account name shown in tool results (default "iCloud"). */
  account?: string;
  /** The Apple ID; iCloud's IMAP login is it. */
  user: string;
  /** An app-specific password. */
  password: string;
  store: KvLike;
  /** Additional owner email addresses (e.g. custom-domain aliases) for self attendee matching. */
  addresses?: () => string[];
  fetch?: typeof fetch;
  now?: () => number;
}

interface DiscoveredHome {
  homeUrl: string;
  userAddresses: string[];
}

export interface ICloudCalendarEntry extends CalendarEntry {
  url: string;
}

interface FetchedResource {
  href: string;
  url: string;
  etag?: string;
  ics: string;
}

export class ICloudCalendar {
  readonly accountName: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #home?: DiscoveredHome;
  #homeLoading?: Promise<DiscoveredHome>;
  #calendarsCache?: { at: number; calendars: ICloudCalendarEntry[] };
  #calendarsLoading?: Promise<ICloudCalendarEntry[]>;
  #notesCache?: { at: number; notes: Record<string, string> };

  constructor(private readonly options: ICloudCalendarOptions) {
    this.accountName = options.account ?? "iCloud";
    // Workers require fetch to be called unbound from its global.
    this.#fetch = options.fetch ?? ((input, init) => fetch(input, init));
    this.#now = options.now ?? Date.now;
  }

  /** Known lowercase email addresses belonging to the iCloud owner. */
  #selfAddresses(home?: DiscoveredHome): Set<string> {
    const out = new Set<string>();
    const add = (addr: string | undefined) => {
      const cleaned = addr?.trim().toLowerCase();
      if (cleaned && cleaned.includes("@")) out.add(cleaned);
    };
    add(this.options.user);
    for (const addr of home?.userAddresses ?? []) add(addr);
    for (const addr of this.options.addresses?.() ?? []) add(addr);
    return out;
  }

  #organizerEmail(home?: DiscoveredHome): string | undefined {
    const fromSettings = this.options.addresses?.().find((a) => a.includes("@"));
    return (
      fromSettings ??
      home?.userAddresses[0] ??
      (this.options.user.includes("@") ? this.options.user : undefined)
    );
  }

  /** Calendar home URL and user addresses, cached in memory and KV. */
  async #homeInfo(fresh = false): Promise<DiscoveredHome> {
    if (!fresh && this.#home) return this.#home;
    if (!fresh && this.#homeLoading) return this.#homeLoading;

    const load = (async (): Promise<DiscoveredHome> => {
      const kvKey = `${HOME_KEY_PREFIX}${this.options.user.toLowerCase()}`;
      if (!fresh) {
        const raw = await this.options.store.get(kvKey).catch(() => null);
        if (raw) {
          try {
            const parsed = JSON.parse(raw) as DiscoveredHome;
            if (parsed.homeUrl && Array.isArray(parsed.userAddresses)) {
              this.#home = parsed;
              return parsed;
            }
          } catch {
            // Re-discover below.
          }
        }
      }
      const discovered = await this.#discover();
      this.#home = discovered;
      await this.options.store.put(kvKey, JSON.stringify(discovered)).catch(() => undefined);
      return discovered;
    })();

    this.#homeLoading = load;
    try {
      return await load;
    } finally {
      if (this.#homeLoading === load) this.#homeLoading = undefined;
    }
  }

  async #discover(): Promise<DiscoveredHome> {
    const principalXml = await this.#dav(
      "PROPFIND",
      ROOT,
      "0",
      propfind("<d:current-user-principal/>")
    );
    const principal = hrefIn(okPropstats(principalXml.text), "current-user-principal");
    if (!principal) throw new Error("iCloud Calendar named no principal for this Apple ID.");
    const principalUrl = new URL(principal, principalXml.url).href;

    const homeXml = await this.#dav(
      "PROPFIND",
      principalUrl,
      "0",
      propfind("<c:calendar-home-set/><c:calendar-user-address-set/>")
    );
    const ok = okPropstats(homeXml.text);
    const home = hrefIn(ok, "calendar-home-set");
    if (!home) throw new Error("iCloud Calendar named no calendar home for this Apple ID.");
    const homeUrl = new URL(home, homeXml.url).href;

    const userAddresses = [
      ...new Set(
        allHrefsIn(ok, "calendar-user-address-set")
          .map((href) => mailtoAddress(href)?.toLowerCase())
          .filter((a): a is string => Boolean(a))
      ),
    ];
    return { homeUrl, userAddresses };
  }

  #legacyLoading?: Promise<Record<string, string>>;
  async #legacyNotes(): Promise<Record<string, string>> {
    if (this.#notesCache && this.#now() - this.#notesCache.at < NOTES_CACHE_TTL_MS)
      return this.#notesCache.notes;
    if (this.#legacyLoading) return this.#legacyLoading;
    this.#legacyLoading = this.options.store.get(NOTES_KEY).then((raw) => {
      const notes = raw === null ? {} : JSON.parse(raw);
      if (!notes || typeof notes !== "object" || Array.isArray(notes))
        throw new Error("Invalid legacy calendar notes.");
      this.#notesCache = { at: this.#now(), notes };
      return notes;
    });
    try {
      return await this.#legacyLoading;
    } finally {
      this.#legacyLoading = undefined;
    }
  }

  #noteKey(calendarId: string, uid: string) {
    return (
      "caldav:note:v2:" +
      [this.options.user.toLowerCase(), calendarId, uid].map(encodeURIComponent).join(":")
    );
  }
  async #note(calendarId: string, uid: string) {
    const value = await this.options.store.get(this.#noteKey(calendarId, uid));
    return value === null
      ? (await this.#legacyNotes())[noteKey(calendarId, uid)]
      : value || undefined;
  }

  async #setPrivateNote(
    calendarId: string,
    uid: string,
    note: string | undefined,
    committed = false
  ) {
    const store = this.options.store;
    const key = this.#noteKey(calendarId, uid);
    try {
      const value = note?.trim() ?? "";
      // Keep a tombstone when deletion would expose an old v1 value.
      if (!value && store.delete && !(await this.#legacyNotes())[noteKey(calendarId, uid)])
        await store.delete(key);
      else await store.put(key, value);
    } catch (error) {
      if (!committed) throw error;
      throw new Error(
        `CalDAV change succeeded for ${uid}, but saving the private note failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error }
      );
    }
  }

  async listCalendars(useCache = false): Promise<CalendarEntry[]> {
    const entries = await this.#listCalendarEntries(useCache);
    return entries.map(({ url: _url, ...entry }) => entry);
  }

  async #listCalendarEntries(useCache = false): Promise<ICloudCalendarEntry[]> {
    if (
      useCache &&
      this.#calendarsCache &&
      this.#now() - this.#calendarsCache.at < CALENDAR_LIST_TTL_MS
    ) {
      return this.#calendarsCache.calendars;
    }
    if (useCache && this.#calendarsLoading) return this.#calendarsLoading;

    const fetchList = (async (): Promise<ICloudCalendarEntry[]> => {
      let home = await this.#homeInfo();
      let listing: { url: string; text: string };
      try {
        listing = await this.#propfindCalendars(home.homeUrl);
      } catch (err) {
        if (err instanceof CalDavError && (err.status === 404 || err.status === 410)) {
          this.#home = undefined;
          home = await this.#homeInfo(true);
          listing = await this.#propfindCalendars(home.homeUrl);
        } else {
          throw err;
        }
      }

      const homePath = normalizePath(new URL(home.homeUrl).pathname);
      const parsed: ICloudCalendarEntry[] = [];
      for (const r of davResponses(listing.text)) {
        const resolvedUrl = new URL(r.href, listing.url).href;
        if (normalizePath(new URL(resolvedUrl).pathname) === homePath) continue;
        const ok = okPropstats(r.body);
        const resourcetype = tagInner(ok, "resourcetype") ?? "";
        if (!/<(?:[\w-]+:)?calendar(?:\s|\/|>)/.test(resourcetype)) continue;
        if (
          /<(?:[\w-]+:)?(?:schedule-inbox|schedule-outbox|notification)(?:\s|\/|>)/.test(
            resourcetype
          )
        ) {
          continue;
        }
        // Skip VTODO-only collections (Apple Reminders).
        const compSet = tagInner(ok, "supported-calendar-component-set");
        if (compSet && !/name=["']VEVENT["']/i.test(compSet)) continue;

        const id = calendarIdFromUrl(resolvedUrl);
        if (!id) continue;
        const summary = tag(ok, "displayname") ?? id;
        const timeZone = extractCalendarTimeZone(tag(ok, "calendar-timezone"));
        const privileges = tagInner(ok, "current-user-privilege-set");
        const isSubscribed = /<(?:[\w-]+:)?subscribed(?:\s|\/|>)/.test(resourcetype);
        const isShared = /<(?:[\w-]+:)?shared(?:\s|\/|>)/.test(resourcetype);
        let accessRole: string;
        if (isSubscribed) {
          accessRole = "reader";
        } else if (privileges) {
          const writable = /<(?:[\w-]+:)?(?:all|write|write-content)(?:\s|\/|>)/.test(privileges);
          accessRole = writable ? (isShared ? "writer" : "owner") : "reader";
        } else {
          accessRole = isShared ? "writer" : "owner";
        }

        parsed.push({
          account: this.accountName,
          id,
          summary,
          primary: false,
          accessRole,
          ...(timeZone && { timeZone }),
          selected: true,
          url: resolvedUrl.endsWith("/") ? resolvedUrl : `${resolvedUrl}/`,
        });
      }

      // Mark one primary calendar: prefer "home", else first writable non-shared, else first writable, else first.
      const primary =
        parsed.find((c) => c.id.toLowerCase() === "home" && c.accessRole !== "reader") ??
        parsed.find((c) => c.accessRole === "owner") ??
        parsed.find((c) => c.accessRole === "writer") ??
        parsed[0];
      if (primary) primary.primary = true;

      this.#calendarsCache = { at: this.#now(), calendars: parsed };
      return parsed;
    })();

    this.#calendarsLoading = fetchList;
    try {
      return await fetchList;
    } finally {
      if (this.#calendarsLoading === fetchList) this.#calendarsLoading = undefined;
    }
  }

  async #propfindCalendars(homeUrl: string) {
    return this.#dav(
      "PROPFIND",
      homeUrl,
      "1",
      propfind(
        "<d:resourcetype/><d:displayname/><c:calendar-timezone/><c:supported-calendar-component-set/><d:current-user-privilege-set/>"
      )
    );
  }

  async #resolveCalendar(calendarId: string | undefined): Promise<ICloudCalendarEntry> {
    const calendars = await this.#listCalendarEntries(true);
    if (!calendars.length) throw new Error("No iCloud calendars were found for this Apple ID.");
    if (!calendarId || calendarId === "primary") {
      return calendars.find((c) => c.primary) ?? calendars[0];
    }
    const found =
      calendars.find((c) => c.id === calendarId) ??
      calendars.find((c) => c.id.toLowerCase() === calendarId.toLowerCase()) ??
      calendars.find((c) => c.summary.toLowerCase() === calendarId.toLowerCase());
    if (found) return found;
    // Refresh once in case a calendar was recently added.
    const fresh = await this.#listCalendarEntries(false);
    const retry =
      fresh.find((c) => c.id === calendarId) ??
      fresh.find((c) => c.id.toLowerCase() === calendarId.toLowerCase()) ??
      fresh.find((c) => c.summary.toLowerCase() === calendarId.toLowerCase());
    if (!retry) {
      throw new Error(
        `iCloud calendar "${calendarId}" not found. Available: ${fresh.map((c) => `${c.id} (${c.summary})`).join(", ")}.`
      );
    }
    return retry;
  }

  async listEvents(args: {
    calendarId?: string;
    timeMin?: string;
    timeMax?: string;
    query?: string;
    maxResults?: number;
    timeZone?: string;
  }): Promise<{
    events: ICloudEventView[];
    truncated: boolean;
    errors: Array<{ account: string; calendarId?: string; error: string }>;
  }> {
    const startMs = args.timeMin ? Date.parse(args.timeMin) : this.#now();
    const endMs = args.timeMax ? Date.parse(args.timeMax) : startMs + DEFAULT_SPAN_MS;
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) {
      throw new Error("timeMin and timeMax must be valid ISO date-times.");
    }
    const [home, calendars] = await Promise.all([
      this.#homeInfo(),
      args.calendarId
        ? this.#resolveCalendar(args.calendarId).then((c) => [c])
        : this.#listCalendarEntries(true),
    ]);
    const selfAddresses = this.#selfAddresses(home);
    const startUtc = formatICalUtc(startMs);
    const endUtc = formatICalUtc(endMs);
    const requestedOffset = args.timeMin ? offsetOf(args.timeMin) : undefined;

    const events: ICloudEventView[] = [];

    const errors: Array<{ account: string; calendarId?: string; error: string }> = [];
    await Promise.all(
      calendars.map(async (cal) => {
        try {
          const vtz = buildQueryVTimezone(
            args.timeZone ?? cal.timeZone,
            requestedOffset,
            startMs,
            endMs
          );
          // Expansion can strip both the recurrence rule and the first RECURRENCE-ID.
          // Read the original range once, expanding only calendars that contain series.
          const range = async (expand: boolean) => {
            const answer = await this.#dav(
              "REPORT",
              cal.url,
              "1",
              calendarRangeReport(startUtc, endUtc, vtz, expand)
            );
            return davResponses(answer.text)
              .flatMap((r) => parseICal(tag(okPropstats(r.body), "calendar-data") ?? ""))
              .filter((v) => v.type === "VCALENDAR");
          };
          const originals = await range(false);
          const series = new Set<string>();
          for (const vcal of originals) {
            const seen = new Set<string>();
            for (const event of vcal.children.filter((c) => c.type === "VEVENT")) {
              const uid = getProp(event, "UID")?.value;
              if (!uid) continue;
              if (
                seen.has(uid) ||
                getProp(event, "RRULE") ||
                getProp(event, "RDATE") ||
                getProp(event, "RECURRENCE-ID")
              )
                series.add(uid);
              seen.add(uid);
            }
          }
          for (const vcal of series.size ? await range(true) : originals) {
            for (const child of vcal.children) {
              if (child.type !== "VEVENT") continue;
              const uid = getProp(child, "UID")?.value.trim();
              const start = getProp(child, "DTSTART");
              if (uid && series.has(uid) && start && !getProp(child, "RECURRENCE-ID"))
                setProp(child, "RECURRENCE-ID", start.value, start.params);
              const view = veventToView(this.accountName, cal.id, child, vcal, {
                displayZone: args.timeZone,
                calendarZone: cal.timeZone,
                selfAddresses,
              });
              if (!view) continue;
              events.push(view);
            }
          }
        } catch (error) {
          errors.push({
            account: this.accountName,
            calendarId: cal.id,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })
    );

    events.sort((a, b) => eventStartMs(a) - eventStartMs(b));
    const maxResults = args.maxResults ?? 50;
    const page: ICloudEventView[] = [];
    const notes = new Map<string, Promise<string | undefined>>();
    // Query searches private notes too. Bound both outstanding reads and total KV work.
    let index = 0;
    while (index < events.length && page.length <= maxResults) {
      const batch = events.slice(
        index,
        index + Math.min(6, args.query ? 6 : maxResults - page.length)
      );
      if (!batch.length) break;
      await Promise.all(
        batch.map(async (event) => {
          const uid = decodeEventSegment(event.recurringEventId ?? event.id);
          const key = this.#noteKey(event.calendarId, uid);
          if (!notes.has(key)) {
            if (notes.size >= 250)
              throw new Error("Too many private notes to search. Narrow the calendar time range.");
            notes.set(key, this.#note(event.calendarId, uid));
          }
          const note = await notes.get(key);
          if (note) event.privateNote = note;
        })
      );
      page.push(...batch.filter((event) => !args.query || matchesQuery(event, args.query)));
      index += batch.length;
    }
    return {
      events: page.slice(0, maxResults),
      truncated: page.length > maxResults || index < events.length,
      errors,
    };
  }

  async #fetchByUid(cal: ICloudCalendarEntry, uid: string): Promise<FetchedResource | undefined> {
    // Fast path: iCloud usually stores events at <calendarUrl><uid>.ics.
    const directUrl = new URL(`${encodeURIComponent(uid)}.ics`, cal.url).href;
    const direct = await this.#request("GET", directUrl, { allow: [404] });
    if (direct.response.status !== 404) {
      const ics = await direct.response.text();
      if (matchesUid(ics, uid)) {
        return {
          href: new URL(direct.url).pathname,
          url: direct.url,
          etag: direct.response.headers.get("etag") ?? undefined,
          ics,
        };
      }
    }
    // Fallback for events whose resource filename differs from their UID.
    const answer = await this.#dav("REPORT", cal.url, "1", calendarUidReport(uid));
    const matches = new Map<string, FetchedResource>();
    for (const r of davResponses(answer.text)) {
      const ok = okPropstats(r.body);
      const ics = tag(ok, "calendar-data");
      if (!ics || !matchesUid(ics, uid)) continue;
      const url = new URL(r.href, answer.url).href;
      matches.set(url, {
        href: r.href,
        url,
        etag: tag(ok, "getetag"),
        ics,
      });
    }
    if (matches.size > 1)
      throw new Error(`Ambiguous iCloud UID "${uid}" matches multiple resources.`);
    return matches.values().next().value;
  }

  async #resolveEventResource(
    cal: ICloudCalendarEntry,
    eventId: string
  ): Promise<{ resource: FetchedResource; uid: string; recurrenceId?: string }> {
    const split = splitOccurrenceId(eventId);
    if (split.recurrenceId) {
      // First look up by the base UID; if absent, try the literal full ID in case a UID ends with _YYYYMMDD.
      const base = await this.#fetchByUid(cal, split.uid);
      if (base) return { resource: base, uid: split.uid, recurrenceId: split.recurrenceId };
      const literalUid = decodeEventSegment(eventId);
      const literal = await this.#fetchByUid(cal, literalUid);
      if (literal) return { resource: literal, uid: literalUid };
    } else {
      const resource = await this.#fetchByUid(cal, split.uid);
      if (resource) return { resource, uid: split.uid };
    }
    throw new Error(`iCloud event "${eventId}" was not found in calendar "${cal.id}".`);
  }

  async getEvent(calendarId: string | undefined, eventId: string): Promise<ICloudEventView> {
    const [home, cal] = await Promise.all([this.#homeInfo(), this.#resolveCalendar(calendarId)]);
    const { resource, uid, recurrenceId } = await this.#resolveEventResource(cal, eventId);
    const vcal = parseICal(resource.ics).find((c) => c.type === "VCALENDAR");
    const found = vcal && findTargetVEvent(vcal, recurrenceId, cal.timeZone);
    if (!vcal || !found) throw new Error(`iCloud event "${eventId}" has no VEVENT data.`);
    const view = veventToView(this.accountName, cal.id, found.vevent, vcal, {
      occurrenceId: eventId,
      calendarZone: cal.timeZone,
      selfAddresses: this.#selfAddresses(home),
      privateNote: await this.#note(cal.id, uid),
    });
    if (!view) throw new Error(`iCloud event "${eventId}" could not be parsed.`);
    return view;
  }

  async createEvent(
    calendarId: string | undefined,
    input: EventInput,
    sendUpdates: SendUpdates
  ): Promise<ICloudEventView> {
    const [home, cal] = await Promise.all([this.#homeInfo(), this.#resolveCalendar(calendarId)]);
    if (cal.accessRole === "reader") {
      throw new Error(`iCloud calendar "${cal.summary}" is read-only.`);
    }
    const uid = crypto.randomUUID().toUpperCase();
    const ics = buildNewEventICal(uid, input, {
      organizerEmail: this.#organizerEmail(home),
      nowMs: this.#now(),
    });
    checkScheduling(sendUpdates, this.#selfAddresses(home), ics);
    const url = new URL(`${encodeURIComponent(uid)}.ics`, cal.url).href;
    await this.#request("PUT", url, {
      body: ics,
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        "if-none-match": "*",
      },
    });
    if (input.privateNote !== undefined) {
      await this.#setPrivateNote(cal.id, uid, input.privateNote, true);
    }
    const vcal = parseICal(ics).find((c) => c.type === "VCALENDAR")!;
    const vevent = vcal.children.find((c) => c.type === "VEVENT")!;
    return veventToView(this.accountName, cal.id, vevent, vcal, {
      displayZone: input.timeZone,
      calendarZone: cal.timeZone,
      selfAddresses: this.#selfAddresses(home),
      privateNote: input.privateNote?.trim() || undefined,
    })!;
  }

  async updateEvent(
    calendarId: string | undefined,
    eventId: string,
    input: EventInput & { addAttendees?: string[]; removeAttendees?: string[] },
    sendUpdates: SendUpdates
  ): Promise<ICloudEventView> {
    const hasCalField =
      input.summary !== undefined ||
      input.description !== undefined ||
      input.location !== undefined ||
      input.start !== undefined ||
      input.end !== undefined ||
      input.timeZone !== undefined ||
      input.attendees !== undefined ||
      input.optionalAttendees !== undefined ||
      Boolean(input.addAttendees?.length) ||
      Boolean(input.removeAttendees?.length) ||
      input.recurrence !== undefined ||
      input.addGoogleMeet !== undefined ||
      input.reminderMinutes !== undefined ||
      input.visibility !== undefined ||
      input.showAs !== undefined ||
      input.colorId !== undefined;
    if (!hasCalField && input.privateNote === undefined) {
      throw new Error("Give at least one field to change.");
    }

    const [home, cal] = await Promise.all([this.#homeInfo(), this.#resolveCalendar(calendarId)]);
    const { resource, uid, recurrenceId } = await this.#resolveEventResource(cal, eventId);

    // privateNote-only update: keep it purely in KV without touching CalDAV.
    if (!hasCalField && input.privateNote !== undefined) {
      const vcal = parseICal(resource.ics).find((c) => c.type === "VCALENDAR")!;
      const found = findTargetVEvent(vcal, recurrenceId, cal.timeZone)!;
      await this.#setPrivateNote(cal.id, uid, input.privateNote);
      return veventToView(this.accountName, cal.id, found.vevent, vcal, {
        occurrenceId: eventId,
        calendarZone: cal.timeZone,
        selfAddresses: this.#selfAddresses(home),
        privateNote: input.privateNote.trim() || undefined,
      })!;
    }

    if (cal.accessRole === "reader") {
      throw new Error(`iCloud calendar "${cal.summary}" is read-only.`);
    }
    checkScheduling(sendUpdates, this.#selfAddresses(home), resource.ics, [
      ...(input.addAttendees ?? []),
      ...(input.removeAttendees ?? []),
    ]);
    let privateNote = input.privateNote === undefined ? await this.#note(cal.id, uid) : undefined;
    const updatedIcs = updateEventICal(resource.ics, input, {
      recurrenceId,
      calendarZone: cal.timeZone,
      organizerEmail: this.#organizerEmail(home),
      nowMs: this.#now(),
    });
    checkScheduling(sendUpdates, this.#selfAddresses(home), updatedIcs);
    const etag = await this.#strongEtag(resource);
    await this.#request("PUT", resource.url, {
      body: updatedIcs,
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        ...(etag && { "if-match": etag }),
      },
    });

    if (input.privateNote !== undefined) {
      await this.#setPrivateNote(cal.id, uid, input.privateNote, true);
      privateNote = input.privateNote.trim() || undefined;
    }
    const vcal = parseICal(updatedIcs).find((c) => c.type === "VCALENDAR")!;
    const found = findTargetVEvent(vcal, recurrenceId, cal.timeZone)!;
    return veventToView(this.accountName, cal.id, found.vevent, vcal, {
      occurrenceId: eventId,
      displayZone: input.timeZone,
      calendarZone: cal.timeZone,
      selfAddresses: this.#selfAddresses(home),
      privateNote,
    })!;
  }

  async deleteEvent(
    calendarId: string | undefined,
    eventId: string,
    sendUpdates: SendUpdates
  ): Promise<{ account: string; calendarId: string; eventId: string; success: true }> {
    const cal = await this.#resolveCalendar(calendarId);
    if (cal.accessRole === "reader") {
      throw new Error(`iCloud calendar "${cal.summary}" is read-only.`);
    }
    const { resource, uid, recurrenceId } = await this.#resolveEventResource(cal, eventId);
    checkScheduling(sendUpdates, this.#selfAddresses(await this.#homeInfo()), resource.ics);
    const etag = await this.#strongEtag(resource);
    if (recurrenceId) {
      const updatedIcs = excludeOccurrenceICal(
        resource.ics,
        recurrenceId,
        this.#now(),
        cal.timeZone
      );
      await this.#request("PUT", resource.url, {
        body: updatedIcs,
        headers: {
          "content-type": "text/calendar; charset=utf-8",
          ...(etag && { "if-match": etag }),
        },
      });
    } else {
      // A bare UID explicitly selects the series. Never delete an orphan override.
      if (!findTargetVEvent(parseICal(resource.ics)[0]))
        throw new Error("Cannot delete a series without its master.");
      await this.#request("DELETE", resource.url, {
        headers: {
          ...(etag && { "if-match": etag }),
        },
        allow: [404],
      });
      await this.#setPrivateNote(cal.id, uid, undefined, true);
    }
    return { account: this.accountName, calendarId: cal.id, eventId, success: true };
  }

  async respond(
    calendarId: string | undefined,
    eventId: string,
    response: "accepted" | "declined" | "tentative",
    comment: string | undefined,
    sendUpdates: SendUpdates
  ): Promise<ICloudEventView> {
    if (sendUpdates === "externalOnly")
      throw new Error(
        'externalOnly is Google-only. Use sendUpdates: "all" or "none" for an iCloud RSVP.'
      );
    const [home, cal] = await Promise.all([this.#homeInfo(), this.#resolveCalendar(calendarId)]);
    const selfAddresses = this.#selfAddresses(home);
    const { resource, uid, recurrenceId } = await this.#resolveEventResource(cal, eventId);
    const privateNote = await this.#note(cal.id, uid);
    const updatedIcs = respondEventICal(resource.ics, selfAddresses, response, {
      recurrenceId,
      calendarZone: cal.timeZone,
      comment,
      nowMs: this.#now(),
    });
    const etag = await this.#strongEtag(resource);
    await this.#request("PUT", resource.url, {
      body: updatedIcs,
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        ...(etag && { "if-match": etag }),
        ...(sendUpdates === "none" && { "schedule-reply": "F" }),
      },
    });
    const vcal = parseICal(updatedIcs).find((c) => c.type === "VCALENDAR")!;
    const found = findTargetVEvent(vcal, recurrenceId, cal.timeZone)!;
    return veventToView(this.accountName, cal.id, found.vevent, vcal, {
      occurrenceId: eventId,
      calendarZone: cal.timeZone,
      selfAddresses,
      privateNote,
    })!;
  }

  /** Busy intervals across writable iCloud calendars (or `calendarIds`) within [timeMin, timeMax]. */
  async busyIntervals(args: { timeMin: string; timeMax: string; calendarIds?: string[] }): Promise<{
    busy: Array<{ start: number; end: number }>;
    calendars: Array<{ account: string; calendarId: string; busy: number; error?: string }>;
  }> {
    const startMs = Date.parse(args.timeMin);
    const endMs = Date.parse(args.timeMax);
    const allCalendars = await this.#listCalendarEntries(true);
    const targets = args.calendarIds
      ? allCalendars.filter(
          (c) =>
            args.calendarIds!.includes(c.id) || (args.calendarIds!.includes("primary") && c.primary)
        )
      : allCalendars.filter((c) => ["owner", "writer"].includes(c.accessRole));

    const home = await this.#homeInfo();
    const selfAddresses = this.#selfAddresses(home);
    const startUtc = formatICalUtc(startMs);
    const endUtc = formatICalUtc(endMs);
    const requestedOffset = offsetOf(args.timeMin);
    const busy: Array<{ start: number; end: number }> = [];
    const checked: Array<{ account: string; calendarId: string; busy: number; error?: string }> =
      [];

    for (const calendarId of new Set(args.calendarIds)) {
      if (!targets.some((c) => c.id === calendarId || (calendarId === "primary" && c.primary)))
        checked.push({
          account: this.accountName,
          calendarId,
          busy: 0,
          error: "Calendar not found.",
        });
    }
    await Promise.all(
      targets.map(async (cal) => {
        try {
          const vtz = buildQueryVTimezone(cal.timeZone, requestedOffset, startMs, endMs);
          const answer = await this.#dav(
            "REPORT",
            cal.url,
            "1",
            calendarRangeReport(startUtc, endUtc, vtz)
          );
          const intervals: Array<{ start: number; end: number }> = [];
          for (const r of davResponses(answer.text)) {
            const ok = okPropstats(r.body);
            const ics = tag(ok, "calendar-data");
            if (!ics) continue;
            for (const vcal of parseICal(ics)) {
              if (vcal.type !== "VCALENDAR") continue;
              for (const child of vcal.children) {
                if (child.type !== "VEVENT") continue;
                const view = veventToView(this.accountName, cal.id, child, vcal, {
                  calendarZone: cal.timeZone,
                  selfAddresses,
                });
                if (!view) continue;
                if (view.showAs === "free" || view.status === "cancelled") continue;
                if (view.myResponseStatus === "declined") continue;
                const s = view.allDay
                  ? midnight(view.start!, cal.timeZone, requestedOffset)
                  : eventStartMs(view);
                const e = view.allDay
                  ? midnight(view.end!, cal.timeZone, requestedOffset)
                  : eventEndMs(view);
                if (e > s && e > startMs && s < endMs) intervals.push({ start: s, end: e });
              }
            }
          }
          busy.push(...intervals);
          checked.push({ account: this.accountName, calendarId: cal.id, busy: intervals.length });
        } catch (error) {
          checked.push({
            account: this.accountName,
            calendarId: cal.id,
            busy: 0,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      })
    );

    return { busy, calendars: checked };
  }

  async #strongEtag(resource: FetchedResource): Promise<string | undefined> {
    const direct = strongEtag(resource.etag);
    if (direct) return direct;
    // Compressed HTTP GET responses often weaken ETags to W/"...", which RFC 9110
    // rejects with 412 in If-Match. PROPFIND returns the strong CalDAV getetag in XML.
    try {
      const answer = await this.#dav("PROPFIND", resource.url, "0", propfind("<d:getetag/>"));
      return strongEtag(tag(okPropstats(answer.text), "getetag"));
    } catch {
      return undefined;
    }
  }

  async #dav(method: string, url: string, depth: string, body: string) {
    const answer = await this.#request(method, url, {
      body,
      headers: { depth, "content-type": "application/xml; charset=utf-8" },
    });
    return { url: answer.url, text: await answer.response.text() };
  }

  /**
   * Follow redirects manually: fetch drops Basic Authorization when iCloud
   * redirects from caldav.icloud.com to the user's partition host.
   */
  async #request(
    method: string,
    url: string,
    init: { body?: string; headers?: Record<string, string>; allow?: number[] }
  ): Promise<{ response: Response; url: string }> {
    const authorization = `Basic ${btoa(`${this.options.user}:${this.options.password}`)}`;
    let target = url;
    for (let hop = 0; hop < 5; hop++) {
      const response = await this.#fetch(target, {
        method,
        body: init.body,
        headers: { ...init.headers, authorization },
        redirect: "manual",
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        target = new URL(location, target).href;
        continue;
      }
      if (response.status === 401 || response.status === 403) {
        throw new CalDavError(
          `iCloud Calendar refused the Apple ID ${this.options.user} with the mail app-specific password (${response.status}).`,
          response.status
        );
      }
      if (!response.ok && !init.allow?.includes(response.status)) {
        const detail = (await response.text().catch(() => "")).slice(0, 300);
        throw new CalDavError(
          `iCloud Calendar answered ${method} ${new URL(target).pathname} with ${response.status}${detail ? `: ${detail}` : ""}`,
          response.status
        );
      }
      return { response, url: target };
    }
    throw new Error(`iCloud Calendar redirected ${method} ${url} too many times.`);
  }
}

export class CalDavError extends Error {
  constructor(
    message: string,
    readonly status: number
  ) {
    super(message);
  }
}

// A CalDAV resource represents one UID, including any detached instances.
function matchesUid(ics: string, uid: string) {
  const roots = parseICal(ics);
  if (roots.length !== 1 || roots[0].type !== "VCALENDAR") return false;
  const events = roots[0].children.filter((c) => c.type === "VEVENT");
  return events.length > 0 && events.every((c) => getProp(c, "UID")?.value === uid);
}

function checkScheduling(
  mode: SendUpdates,
  self: Set<string>,
  ics: string,
  changes: string[] = []
) {
  if (mode === "all") return;
  const attendees = parseICal(ics).flatMap((v) =>
    v.children
      .filter((c) => c.type === "VEVENT")
      .flatMap((c) => getProps(c, "ATTENDEE").map((p) => p.value))
  );
  if (
    mode === "externalOnly" ||
    [...attendees, ...changes].some((a) => !self.has(mailtoAddress(a)?.toLowerCase() ?? ""))
  ) {
    throw new Error(
      'iCloud CalDAV does not support externalOnly or guaranteed silent organizer changes with guests. Use sendUpdates: "all" or Google Calendar.'
    );
  }
}

function strongEtag(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  if (!trimmed || /^W\//i.test(trimmed)) return undefined;
  return trimmed;
}

function noteKey(calendarId: string, uid: string): string {
  return `${calendarId}/${encodeEventSegment(uid)}`;
}

function normalizePath(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

function calendarIdFromUrl(url: string): string | undefined {
  const segments = new URL(url).pathname.split("/").filter(Boolean);
  const last = segments.at(-1);
  if (!last) return undefined;
  try {
    return decodeURIComponent(last);
  } catch {
    return last;
  }
}

function eventStartMs(event: { start?: string; allDay?: boolean }): number {
  if (!event.start) return 0;
  return Date.parse(event.allDay ? `${event.start}T00:00:00Z` : event.start) || 0;
}

function eventEndMs(event: { end?: string; start?: string; allDay?: boolean }): number {
  const value = event.end ?? event.start;
  if (!value) return 0;
  return Date.parse(event.allDay ? `${value}T00:00:00Z` : value) || 0;
}

function matchesQuery(event: ICloudEventView, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const parts = [
    event.summary,
    event.description,
    event.privateNote,
    event.location,
    event.organizer,
    ...(event.attendees?.flatMap((a) => [a.email, a.displayName]) ?? []),
  ];
  return parts.some((p) => p && p.toLowerCase().includes(needle));
}

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function propfind(props: string): string {
  return `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/"><d:prop>${props}</d:prop></d:propfind>`;
}

function formatTzOffset(minutes: number): string {
  const sign = minutes < 0 ? "-" : "+";
  const abs = Math.abs(minutes);
  const hh = String(Math.floor(abs / 60)).padStart(2, "0");
  const mm = String(abs % 60).padStart(2, "0");
  return `${sign}${hh}${mm}`;
}

function buildQueryVTimezone(
  timeZone: string | undefined,
  offset: number | undefined,
  start: number,
  end: number
) {
  if (!timeZone && !offset) return undefined;
  const tz = zoneComponent(timeZone ?? `UTC${formatTzOffset(offset!)}`, start, end, offset);
  return [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//mail-calendar-mcp//iCloud CalDAV//EN",
    serializeICal(tz).trim(),
    "END:VCALENDAR",
  ].join("\r\n");
}

function calendarRangeReport(
  startUtc: string,
  endUtc: string,
  vtimezone?: string,
  expand = true
): string {
  const expansion = expand ? `<c:expand start="${startUtc}" end="${endUtc}"/>` : "";
  const tz = vtimezone ? `<c:timezone>${escapeXml(vtimezone)}</c:timezone>` : "";
  return `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data>${expansion}</c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="${startUtc}" end="${endUtc}"/></c:comp-filter></c:comp-filter></c:filter>${tz}</c:calendar-query>`;
}

function calendarUidReport(uid: string): string {
  return `<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:prop-filter name="UID"><c:text-match>${escapeXml(uid)}</c:text-match></c:prop-filter></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>`;
}

/** Extract <response> blocks with their top-level <href>. */
export function davResponses(xml: string): Array<{ href: string; body: string }> {
  const out: Array<{ href: string; body: string }> = [];
  const re = /<((?:[\w-]+:)?)response(?:\s[^>]*)?>([\s\S]*?)<\/\1response>/gi;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const href = tag(m[2], "href");
    if (href) out.push({ href, body: m[2] });
  }
  return out;
}

/** Concatenate the <prop> bodies of all 2xx <propstat> elements (ignoring 404 propstats). */
export function okPropstats(xml: string): string {
  const chunks: string[] = [];
  const re = /<((?:[\w-]+:)?)propstat(?:\s[^>]*)?>([\s\S]*?)<\/\1propstat>/gi;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const status = tag(m[2], "status") ?? "";
    if (/\s2\d\d\b/.test(status) || !status) {
      chunks.push(m[2]);
    }
  }
  return chunks.length ? chunks.join("\n") : xml;
}

function tagInner(xml: string, name: string): string | undefined {
  const re = new RegExp(`<((?:[\\w-]+:)?)${name}(?:\\s[^>]*[^/>])?>([\\s\\S]*?)</\\1${name}>`, "i");
  return re.exec(xml)?.[2];
}

function tag(xml: string, name: string): string | undefined {
  const inner = tagInner(xml, name);
  if (!inner) return undefined;
  const trimmed = inner.trim();
  if (!trimmed) return undefined;
  const cdata = /^<!\[CDATA\[([\s\S]*?)\]\]>$/.exec(trimmed);
  if (cdata) return cdata[1];
  return decodeEntities(trimmed);
}

function hrefIn(xml: string, property: string): string | undefined {
  const inner = tagInner(xml, property);
  return inner ? tag(inner, "href") : undefined;
}

function allHrefsIn(xml: string, property: string): string[] {
  const inner = tagInner(xml, property);
  if (!inner) return [];
  const out: string[] = [];
  const re = /<((?:[\w-]+:)?)href(?:\s[^>]*)?>([\s\S]*?)<\/\1href>/gi;
  for (let m = re.exec(inner); m; m = re.exec(inner)) {
    const val = decodeEntities(m[2].trim());
    if (val) out.push(val);
  }
  return out;
}

function decodeEntities(text: string): string {
  return text
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
    .replace(/&amp;/g, "&");
}
