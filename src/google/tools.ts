/**
 * Calendar tools for iCloud Calendar (CalDAV) and every linked Google account,
 * prefixed calendar_ and taking an `account`, plus Google account nicknames.
 * Gmail is served by the mail_* tools in src/mail/.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { registerTool, toolResult } from "../mcp/tooling.js";
import type { ICloudCalendar } from "../icloud/calendar.js";
import { accountName, type GoogleAccounts, type GoogleAccountSummary } from "./accounts.js";
import { atOffset, bound, Calendar, freeWindows, mergedIntervals, offsetOf } from "./calendar.js";

type Kind = "read" | "write" | "destructive";

/** How a host should use the calendar tools; read once per session. */
export function googleInstructions(
  accounts: GoogleAccountSummary[],
  manageUrl: string,
  hasICloudCalendar = false
): string {
  // The account list grows with every link, so it comes last.
  const linked = accounts.length
    ? `Accounts are linked and removed at ${manageUrl}. Linked Google accounts: ${accounts.map((a) => `${accountName(a)}: ${a.services.join(", ") || "no services"}`).join("; ")}.`
    : `No Google account is linked yet; accounts are linked at ${manageUrl}.`;
  const scope = hasICloudCalendar
    ? 'iCloud Calendar (account="iCloud") and every linked Google account'
    : "Google Calendar for every linked Google account";
  return `calendar_* tools serve ${scope}. They take account=<address or nickname>: without it, calendar_list_events, calendar_list_calendars and calendar_find_free_time cover every account, and the others need it when several are linked. Event IDs only work with the account they came from. ${linked}`;
}

export interface CalendarToolServices {
  google?: GoogleAccounts;
  icloudCalendar?: ICloudCalendar;
  icloudAddresses?: () => string[];
}

function eventStartMillis(event: { start?: string; allDay?: boolean }): number {
  if (!event.start) return 0;
  return Date.parse(event.allDay ? `${event.start}T00:00:00Z` : event.start) || 0;
}

export function registerGoogleTools(
  server: McpServer,
  accountsOrServices: GoogleAccounts | CalendarToolServices
): void {
  const services: CalendarToolServices =
    "resolveAll" in accountsOrServices ? { google: accountsOrServices } : accountsOrServices;
  const { google, icloudCalendar, icloudAddresses } = services;
  const calendar = google ? new Calendar(google) : undefined;

  function tool(
    name: string,
    description: string,
    inputSchema: z.ZodRawShape,
    kind: Kind,
    fn: (args: any) => Promise<unknown>
  ) {
    registerTool(
      server,
      name,
      {
        description,
        inputSchema,
        annotations: {
          readOnlyHint: kind === "read",
          destructiveHint: kind === "destructive",
          idempotentHint: kind === "read",
          openWorldHint: true,
        },
      },
      (args) => toolResult(() => fn(args))
    );
  }

  function isIcloudSelector(value: string): boolean {
    if (!icloudCalendar) return false;
    const wanted = value.trim().toLowerCase();
    if (wanted === "icloud" || wanted === icloudCalendar.accountName.toLowerCase()) return true;
    return (icloudAddresses?.() ?? []).some((addr) => addr.trim().toLowerCase() === wanted);
  }

  async function resolveReadTargets(
    selector?: string
  ): Promise<{ icloud: boolean; google: string[] }> {
    if (selector) {
      if (isIcloudSelector(selector)) return { icloud: true, google: [] };
      if (google) return { icloud: false, google: await google.resolveAll(selector, "calendar") };
      throw new Error(
        `"${selector}" is not a configured calendar account.${icloudCalendar ? ` Available: ${icloudCalendar.accountName}.` : ""}`
      );
    }
    const googleTargets = google
      ? await google.resolveAll(undefined, "calendar").catch(() => [])
      : [];
    const hasIcloud = Boolean(icloudCalendar);
    if (!hasIcloud && !googleTargets.length) {
      if (google) await google.resolveAll(undefined, "calendar");
      throw new Error("No calendar account is configured.");
    }
    return { icloud: hasIcloud, google: googleTargets };
  }

  async function resolveSingleTarget(
    selector?: string
  ): Promise<{ kind: "icloud" } | { kind: "google"; email: string }> {
    if (selector) {
      if (isIcloudSelector(selector)) return { kind: "icloud" };
      if (google) return { kind: "google", email: await google.resolve(selector, "calendar") };
      throw new Error(
        `"${selector}" is not a configured calendar account.${icloudCalendar ? ` Available: ${icloudCalendar.accountName}.` : ""}`
      );
    }
    const googleTargets = google
      ? await google.resolveAll(undefined, "calendar").catch(() => [])
      : [];
    if (icloudCalendar && googleTargets.length === 0) return { kind: "icloud" };
    if (!icloudCalendar && googleTargets.length === 1) {
      return { kind: "google", email: googleTargets[0] };
    }
    if (icloudCalendar && googleTargets.length > 0) {
      throw new Error(
        `Several calendar accounts are configured; pass account as "${icloudCalendar.accountName}" or one of: ${googleTargets.join(", ")}.`
      );
    }
    if (google) return { kind: "google", email: await google.resolve(undefined, "calendar") };
    throw new Error("No calendar account is configured.");
  }

  // Each field gets its own schema instance: a shared one is emitted as a JSON
  // Schema $ref, which strict host validators may not resolve.
  // Accounts are named by address, nickname, or "iCloud", so these are not email fields.
  const account = () =>
    z
      .string()
      .min(1)
      .max(254)
      .optional()
      .describe(
        'Calendar account: "iCloud", a linked Google address, or its nickname (see list_accounts). Required when several calendar accounts are configured.'
      );
  const anyAccount = () =>
    z
      .string()
      .min(1)
      .max(254)
      .optional()
      .describe(
        'Calendar account: "iCloud", a linked Google address, or its nickname (see list_accounts). Omit to cover every calendar account.'
      );
  const id = (description: string) => z.string().min(1).describe(description);
  if (google) {
    tool(
      "set_account_nickname",
      "Give a linked Google account a nickname such as work or personal, usable as an account in the mail_* and calendar_* tools. An empty nickname removes it. Only when the user asks.",
      {
        account: z.string().min(1).max(254).describe("The account's address or current nickname."),
        nickname: z
          .string()
          .max(32)
          .describe("1-32 letters, digits, spaces, dots, dashes or underscores; empty to remove."),
      },
      "write",
      async (args) => ({
        success: true,
        account: await google.setNickname(args.account, args.nickname),
      })
    );
  }

  // ------------------------------------------------------------- Calendar

  const calendarId = () =>
    z
      .string()
      .min(1)
      .optional()
      .describe("Calendar ID from calendar_list_calendars; defaults to the primary calendar.");
  const sendUpdates = () =>
    z
      .enum(["all", "externalOnly", "none"])
      .optional()
      .describe(
        "Whether to email attendees about the change (Google: all/externalOnly/none; iCloud: none suppresses scheduling replies). Default all."
      );
  const eventFields = {
    summary: z.string().max(1024).optional().describe("Title (visible to all guests)."),
    start: z
      .string()
      .optional()
      .describe(
        "YYYY-MM-DD for all-day events, or an ISO date-time such as 2026-10-08T14:00:00+08:00 (without an offset, give timeZone)."
      ),
    end: z
      .string()
      .optional()
      .describe(
        "Same form as start. Defaults to one hour after start, or one day for all-day events. An all-day end date is exclusive."
      ),
    timeZone: z.string().optional().describe("IANA time zone, e.g. Asia/Taipei."),
    description: z
      .string()
      .max(8000)
      .optional()
      .describe(
        "Event description (visible to all guests and emailed in invitations; use privateNote for internal notes)."
      ),
    privateNote: z
      .string()
      .max(1024)
      .optional()
      .describe(
        "Private note invisible to guests (Google: extendedProperties.private; iCloud: connector KV storage). Readable via API. Empty string clears it."
      ),
    location: z.string().max(1024).optional(),
    attendees: z
      .array(z.string().email())
      .max(100)
      .optional()
      .describe("Required attendees; replaces the list. Invitations are emailed per sendUpdates."),
    optionalAttendees: z.array(z.string().email()).max(100).optional(),
    recurrence: z
      .array(z.string())
      .max(10)
      .optional()
      .describe('RFC 5545 lines, e.g. ["RRULE:FREQ=WEEKLY;BYDAY=MO;COUNT=10"].'),
    addGoogleMeet: z
      .boolean()
      .optional()
      .describe("Attach a new Google Meet link (Google Calendar only)."),
    reminderMinutes: z
      .array(z.number().int().min(0).max(40320))
      .max(5)
      .optional()
      .describe("Popup reminders, minutes before start; [] for none. Omit for calendar defaults."),
    visibility: z.enum(["default", "public", "private", "confidential"]).optional(),
    showAs: z.enum(["busy", "free"]).optional(),
    colorId: z.string().optional().describe("Google event color ID, 1-11."),
  };

  tool(
    "calendar_list_calendars",
    "List iCloud and Google calendars with their IDs, access roles and whether they are shown. Without account, lists every connected account's calendars.",
    { account: anyAccount() },
    "read",
    async (args) => {
      const targets = await resolveReadTargets(args.account);
      const tasks: Promise<unknown[]>[] = [];
      if (targets.icloud && icloudCalendar) {
        tasks.push(
          icloudCalendar
            .listCalendars()
            .catch((error: Error) => [
              { account: icloudCalendar.accountName, error: error.message },
            ])
        );
      }
      if (calendar) {
        for (const email of targets.google) {
          tasks.push(
            calendar
              .listCalendars(email)
              .catch((error: Error) => [{ account: email, error: error.message }])
          );
        }
      }
      const lists = await Promise.all(tasks);
      return { calendars: lists.flat() };
    }
  );
  tool(
    "calendar_list_events",
    "List iCloud and Google Calendar events in a time range, expanded into single occurrences and sorted by start. Without account, merges every connected account's shown calendars; without calendarId, covers each account's shown calendars. Starts from now when timeMin is omitted. Each event carries its account and calendarId for follow-up calls.",
    {
      account: anyAccount(),
      calendarId: z.string().optional().describe("One calendar; default: all shown calendars."),
      timeMin: z
        .string()
        .optional()
        .describe("Earliest end time, ISO date-time with offset, e.g. 2026-10-08T00:00:00+08:00."),
      timeMax: z.string().optional().describe("Latest start time, ISO date-time with offset."),
      query: z
        .string()
        .optional()
        .describe("Free-text search over titles, descriptions, locations and attendees."),
      maxResults: z.number().int().min(1).max(250).optional().describe("Default 50."),
      pageToken: z.string().optional().describe("Needs one Google account and a calendarId."),
      timeZone: z
        .string()
        .optional()
        .describe("IANA zone for returned times; default each calendar's."),
    },
    "read",
    async (args) => {
      const targets = await resolveReadTargets(args.account);
      if (!targets.icloud && calendar) {
        return calendar.listEvents(targets.google, args);
      }
      if (args.pageToken) {
        throw new Error("pageToken is only supported for one Google account with a calendarId.");
      }
      const timeMin = bound(args.timeMin, "timeMin") ?? new Date().toISOString();
      const timeMax = bound(args.timeMax, "timeMax");
      const maxResults = args.maxResults ?? 50;
      const icloudArgs = {
        calendarId: args.calendarId,
        timeMin,
        timeMax,
        query: args.query,
        maxResults,
        timeZone: args.timeZone,
      };
      if (targets.icloud && icloudCalendar && !targets.google.length) {
        const res = await icloudCalendar.listEvents(icloudArgs);
        return {
          accounts: [icloudCalendar.accountName],
          events: res.events,
          truncated: res.truncated,
          ...(res.errors.length && { errors: res.errors }),
        };
      }
      const [icloudRes, googleRes] = await Promise.all([
        icloudCalendar!.listEvents(icloudArgs).catch((error: Error) => ({
          events: [] as any[],
          truncated: false,
          errors: [{ account: icloudCalendar!.accountName, error: error.message }],
        })),
        calendar!.listEvents(targets.google, { ...args, timeMin, timeMax }),
      ]);
      const combined = [...icloudRes.events, ...googleRes.events].sort(
        (a, b) => eventStartMillis(a) - eventStartMillis(b)
      );
      const errors = [...icloudRes.errors, ...(("errors" in googleRes && googleRes.errors) || [])];
      const truncated =
        icloudRes.truncated ||
        Boolean("truncated" in googleRes && googleRes.truncated) ||
        Boolean("nextPageToken" in googleRes && googleRes.nextPageToken) ||
        combined.length > maxResults;
      return {
        accounts: [icloudCalendar!.accountName, ...targets.google],
        events: combined.slice(0, maxResults),
        truncated,
        ...(errors.length && { errors }),
      };
    }
  );
  tool(
    "calendar_get_event",
    "Read one iCloud or Google Calendar event with attendees, responses and conference link.",
    { account: account(), calendarId: calendarId(), eventId: id("Event ID.") },
    "read",
    async (args) => {
      const target = await resolveSingleTarget(args.account);
      if (target.kind === "icloud") {
        return icloudCalendar!.getEvent(args.calendarId, args.eventId);
      }
      return calendar!.getEvent(target.email, args.calendarId ?? "primary", args.eventId);
    }
  );
  tool(
    "calendar_create_event",
    "Create an iCloud or Google Calendar event. Confirm attendees with the user first: invitations are emailed (sendUpdates). When several calendar accounts exist, ask which account to use when unclear.",
    {
      account: account(),
      calendarId: calendarId(),
      ...eventFields,
      summary: z.string().min(1).max(1024).describe("Title."),
      start: eventFields.start.unwrap().describe(eventFields.start.description!),
      sendUpdates: sendUpdates(),
    },
    "write",
    async (args) => {
      const target = await resolveSingleTarget(args.account);
      if (target.kind === "icloud") {
        return icloudCalendar!.createEvent(args.calendarId, args, args.sendUpdates ?? "all");
      }
      return calendar!.createEvent(
        target.email,
        args.calendarId ?? "primary",
        args,
        args.sendUpdates ?? "all"
      );
    }
  );
  tool(
    "calendar_update_event",
    "Change an iCloud or Google Calendar event; only given fields change. Moving start alone keeps the event's length. addAttendees/removeAttendees edit the guest list; attendees replaces it. For a recurring event, an occurrence ID changes that occurrence and the series ID (recurringEventId) changes the series.",
    {
      account: account(),
      calendarId: calendarId(),
      eventId: id("Event ID."),
      ...eventFields,
      addAttendees: z.array(z.string().email()).max(100).optional(),
      removeAttendees: z.array(z.string().email()).max(100).optional(),
      sendUpdates: sendUpdates(),
    },
    "write",
    async (args) => {
      const target = await resolveSingleTarget(args.account);
      if (target.kind === "icloud") {
        return icloudCalendar!.updateEvent(
          args.calendarId,
          args.eventId,
          args,
          args.sendUpdates ?? "all"
        );
      }
      return calendar!.updateEvent(
        target.email,
        args.calendarId ?? "primary",
        args.eventId,
        args,
        args.sendUpdates ?? "all"
      );
    }
  );
  tool(
    "calendar_delete_event",
    "Delete an iCloud or Google Calendar event (or cancel it for its guests). Only when the user asked.",
    {
      account: account(),
      calendarId: calendarId(),
      eventId: id("Event ID."),
      sendUpdates: sendUpdates(),
    },
    "destructive",
    async (args) => {
      const target = await resolveSingleTarget(args.account);
      if (target.kind === "icloud") {
        return icloudCalendar!.deleteEvent(
          args.calendarId,
          args.eventId,
          args.sendUpdates ?? "all"
        );
      }
      return calendar!.deleteEvent(
        target.email,
        args.calendarId ?? "primary",
        args.eventId,
        args.sendUpdates ?? "all"
      );
    }
  );
  tool(
    "calendar_respond_to_event",
    "Accept, decline or tentatively accept an invitation as the given account; the organizer is notified per sendUpdates. Only when the user asked.",
    {
      account: account(),
      calendarId: calendarId(),
      eventId: id("Event ID."),
      response: z.enum(["accepted", "declined", "tentative"]),
      comment: z.string().max(1000).optional().describe("Note to the organizer."),
      sendUpdates: sendUpdates(),
    },
    "write",
    async (args) => {
      const target = await resolveSingleTarget(args.account);
      if (target.kind === "icloud") {
        return icloudCalendar!.respond(
          args.calendarId,
          args.eventId,
          args.response,
          args.comment,
          args.sendUpdates ?? "all"
        );
      }
      return calendar!.respond(
        target.email,
        args.calendarId ?? "primary",
        args.eventId,
        args.response,
        args.comment,
        args.sendUpdates ?? "all"
      );
    }
  );
  tool(
    "calendar_find_free_time",
    "Find time free on all of the user's calendars (iCloud and Google) between timeMin and timeMax (events shown as free are ignored). Without account, combines every connected account. Returns free windows of at least durationMinutes and the merged busy times; working hours are not applied.",
    {
      account: anyAccount(),
      timeMin: z.string().describe("ISO date-time with offset."),
      timeMax: z.string().describe("ISO date-time with offset."),
      durationMinutes: z.number().int().min(5).max(1440).optional().describe("Default 30."),
      calendarIds: z
        .array(z.string())
        .max(50)
        .optional()
        .describe(
          "Only these calendars (needs account); default: calendars the account owns or edits."
        ),
    },
    "read",
    async (args) => {
      if (args.calendarIds && !args.account) throw new Error("calendarIds needs an account.");
      const targets = await resolveReadTargets(args.account);
      if (!targets.icloud && calendar) {
        return calendar.findFreeTime(targets.google, args);
      }
      const timeMin = bound(args.timeMin, "timeMin")!;
      const timeMax = bound(args.timeMax, "timeMax")!;
      const from = Date.parse(timeMin);
      const to = Date.parse(timeMax);
      if (!(to > from)) throw new Error("timeMax must be after timeMin.");

      const [icloudBusy, googleBusy] = await Promise.all([
        icloudCalendar!
          .busyIntervals({ timeMin, timeMax, calendarIds: args.calendarIds })
          .catch((error: Error) => ({
            busy: [] as Array<{ start: number; end: number }>,
            calendars: [
              {
                account: icloudCalendar!.accountName,
                calendarId: "*",
                busy: 0,
                error: error.message,
              },
            ],
          })),
        targets.google.length && calendar
          ? calendar.busyIntervals(targets.google, {
              timeMin,
              timeMax,
              calendarIds: args.calendarIds,
            })
          : Promise.resolve({ busy: [], calendars: [] }),
      ]);

      const busy = [...icloudBusy.busy, ...googleBusy.busy];
      const minMs = (args.durationMinutes ?? 30) * 60000;
      const offset = offsetOf(timeMin);
      const iso = (ms: number) => atOffset(ms, offset);
      return {
        timeMin,
        timeMax,
        durationMinutes: args.durationMinutes ?? 30,
        free: freeWindows(busy, from, to, minMs).map((window) => ({
          start: iso(window.start),
          end: iso(window.end),
          minutes: Math.round((window.end - window.start) / 60000),
        })),
        busy: mergedIntervals(busy)
          .filter((interval) => interval.end > from && interval.start < to)
          .map((interval) => ({ start: iso(interval.start), end: iso(interval.end) })),
        calendars: [...icloudBusy.calendars, ...googleBusy.calendars],
      };
    }
  );
}
