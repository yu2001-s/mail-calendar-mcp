import { describe, expect, it, vi } from "vitest";
import { ICloudCalendar } from "./calendar.js";
import {
  buildNewEventICal,
  decodeEventSegment,
  encodeEventSegment,
  excludeOccurrenceICal,
  parseICal,
  respondEventICal,
  unfoldICal,
  updateEventICal,
  veventToView,
} from "./ical.js";

function memoryKv() {
  const map = new Map<string, string>();
  return {
    map,
    async get(key: string) {
      return map.get(key) ?? null;
    },
    async put(key: string, value: string) {
      map.set(key, value);
    },
  };
}

function xmlResponse(xml: string, status = 207) {
  return new Response(xml, {
    status,
    headers: { "content-type": "application/xml; charset=utf-8" },
  });
}

function escapeXml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

describe("iCalendar parser and writer", () => {
  it("parses folded lines, quoted params with colons, TZID, DURATION, and attendees", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VEVENT",
      "UID:EVT/WITH/SLASH@icloud.com",
      "SUMMARY:Board\\, Review\\; Q4",
      "DESCRIPTION:Line one\\nLine two",
      " updated continuation",
      "LOCATION:Room 9F",
      "DTSTART;TZID=Asia/Taipei:20261215T140000",
      "DURATION:PT1H30M",
      'ORGANIZER;CN="Boss: Lead":mailto:boss@example.com',
      'ATTENDEE;CN="Alice: PM";ROLE=REQ-PARTICIPANT;PARTSTAT=ACCEPTED:mailto:alice@example.com',
      'ATTENDEE;CN="Peter";ROLE=OPT-PARTICIPANT;PARTSTAT=NEEDS-ACTION:mailto:peter@poieti.com',
      "CLASS:PRIVATE",
      "TRANSP:OPAQUE",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const [vcal] = parseICal(ics);
    const vevent = vcal.children[0];
    const view = veventToView("iCloud", "home", vevent, vcal, {
      selfAddresses: new Set(["peter@poieti.com"]),
      privateNote: "Internal memo",
    })!;

    expect(view.id).toBe(encodeEventSegment("EVT/WITH/SLASH@icloud.com"));
    expect(view.id).not.toContain("/");
    expect(decodeEventSegment(view.id)).toBe("EVT/WITH/SLASH@icloud.com");
    expect(view.summary).toBe("Board, Review; Q4");
    expect(view.description).toBe("Line one\nLine twoupdated continuation");
    expect(view.privateNote).toBe("Internal memo");
    expect(view.location).toBe("Room 9F");
    expect(view.start).toBe("2026-12-15T14:00:00+08:00");
    expect(view.end).toBe("2026-12-15T15:30:00+08:00");
    expect(view.allDay).toBe(false);
    expect(view.timeZone).toBe("Asia/Taipei");
    expect(view.organizer).toBe("boss@example.com");
    expect(view.myResponseStatus).toBe("needsAction");
    expect(view.visibility).toBe("private");
    expect(view.showAs).toBe("busy");
    expect(view.attendees).toEqual([
      { email: "alice@example.com", displayName: "Alice: PM", responseStatus: "accepted" },
      {
        email: "peter@poieti.com",
        displayName: "Peter",
        responseStatus: "needsAction",
        optional: true,
        self: true,
      },
    ]);
  });

  it("handles Windows TZIDs and VTIMEZONE fallbacks", () => {
    const ics = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "BEGIN:VTIMEZONE",
      "TZID:Custom/+0530",
      "BEGIN:STANDARD",
      "TZOFFSETFROM:+0530",
      "TZOFFSETTO:+0530",
      "END:STANDARD",
      "END:VTIMEZONE",
      "BEGIN:VEVENT",
      "UID:win-tz",
      "SUMMARY:Sync",
      "DTSTART;TZID=Taipei Standard Time:20261215T100000",
      "DTEND;TZID=Taipei Standard Time:20261215T110000",
      "END:VEVENT",
      "BEGIN:VEVENT",
      "UID:custom-tz",
      "SUMMARY:Custom",
      "DTSTART;TZID=Custom/+0530:20261215T100000",
      "DTEND;TZID=Custom/+0530:20261215T110000",
      "END:VEVENT",
      "END:VCALENDAR",
    ].join("\r\n");

    const [vcal] = parseICal(ics);
    const win = veventToView("iCloud", "home", vcal.children[1], vcal)!;
    expect(win.start).toBe("2026-12-15T10:00:00+08:00");
    expect(win.timeZone).toBe("Asia/Taipei");

    const custom = veventToView("iCloud", "home", vcal.children[2], vcal)!;
    expect(custom.start).toBe("2026-12-15T10:00:00+05:30");
  });

  it("builds new events, updates fields while preserving unknown properties, and excludes occurrences", () => {
    const ics = buildNewEventICal(
      "UID-1",
      {
        summary: "Standup",
        start: "2026-12-15T09:00:00+08:00",
        timeZone: "Asia/Taipei",
        location: "Office",
        attendees: ["alice@example.com"],
        recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4"],
        reminderMinutes: [15],
      },
      { organizerEmail: "peter@poieti.com", nowMs: Date.parse("2026-12-13T00:00:00Z") }
    );
    const unfolded = unfoldICal(ics).join("\n");
    expect(unfolded).toContain("DTSTART;TZID=Asia/Taipei:20261215T090000");
    expect(unfolded).toContain("DTEND;TZID=Asia/Taipei:20261215T100000");
    expect(unfolded).toContain("ORGANIZER:mailto:peter@poieti.com");
    expect(unfolded).toContain(
      "ATTENDEE;ROLE=REQ-PARTICIPANT;PARTSTAT=NEEDS-ACTION;RSVP=TRUE:mailto:alice@example.com"
    );
    expect(unfolded).toContain("RRULE:FREQ=WEEKLY;BYDAY=TU;COUNT=4");
    expect(unfolded).toContain("TRIGGER:-PT15M");

    // Moving start alone keeps the 1-hour length and preserves X-APPLE properties.
    const withApple = ics.replace(
      "END:VEVENT",
      "X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC\r\nEND:VEVENT"
    );
    const updated = updateEventICal(withApple, {
      start: "2026-12-16T10:00:00+08:00",
      timeZone: "Asia/Taipei",
      addAttendees: ["bob@example.com"],
    });
    const unfoldedUpdated = unfoldICal(updated).join("\n");
    expect(unfoldedUpdated).toContain("X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC");
    expect(unfoldedUpdated).toContain("DTSTART;TZID=Asia/Taipei:20261216T100000");
    expect(unfoldedUpdated).toContain("DTEND;TZID=Asia/Taipei:20261216T110000");
    expect(unfoldedUpdated).toContain("mailto:alice@example.com");
    expect(unfoldedUpdated).toContain("mailto:bob@example.com");

    // Excluding a single recurring occurrence adds EXDATE.
    const excluded = excludeOccurrenceICal(updated, "20261223T020000Z");
    expect(excluded).toContain("EXDATE:20261223T020000Z");

    // Responding updates owner's PARTSTAT.
    const responded = respondEventICal(updated, new Set(["alice@example.com"]), "accepted", {
      comment: "See you!",
    });
    expect(responded).toContain("PARTSTAT=ACCEPTED");
    expect(responded).toContain("COMMENT:See you!");
  });

  it("rejects Google Meet on iCloud events", () => {
    expect(() =>
      buildNewEventICal("UID-MEET", {
        summary: "Call",
        start: "2026-12-15T10:00:00+08:00",
        addGoogleMeet: true,
      })
    ).toThrow(/Google Meet/);
  });
});

describe("ICloudCalendar CalDAV client", () => {
  function mockCaldav() {
    const stored = new Map<string, { etag: string; ics: string }>([
      [
        "/123/calendars/home/EVT-1.ics",
        {
          etag: '"etag-1"',
          ics: [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "BEGIN:VEVENT",
            "UID:EVT-1",
            "SUMMARY:Dentist",
            "DTSTART:20261215T060000Z",
            "DTEND:20261215T070000Z",
            "LOCATION:Taipei Clinic",
            "TRANSP:OPAQUE",
            "END:VEVENT",
            "END:VCALENDAR",
          ].join("\r\n"),
        },
      ],
      [
        "/123/calendars/work/INV-1.ics",
        {
          etag: '"etag-inv"',
          ics: [
            "BEGIN:VCALENDAR",
            "VERSION:2.0",
            "BEGIN:VEVENT",
            "UID:INV-1",
            "SUMMARY:Partner Sync",
            "DTSTART:20261215T080000Z",
            "DTEND:20261215T090000Z",
            "ORGANIZER:mailto:partner@acme.com",
            "ATTENDEE;PARTSTAT=NEEDS-ACTION;X-APPLE-NEEDS-REPLY=TRUE:mailto:peter@poieti.com",
            "END:VEVENT",
            "END:VCALENDAR",
          ].join("\r\n"),
        },
      ],
    ]);
    const calls: Array<{ method: string; url: string; headers: Headers; body: string }> = [];

    const fetchMock = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : "";
      calls.push({ method, url, headers, body });

      // Simulate iCloud redirect from root to partition host.
      if (url === "https://caldav.icloud.com/") {
        return new Response(null, {
          status: 301,
          headers: { location: "https://p42-caldav.icloud.com/" },
        });
      }
      if (url === "https://p42-caldav.icloud.com/" && method === "PROPFIND") {
        return xmlResponse(`
          <multistatus xmlns="DAV:">
            <response>
              <href>/</href>
              <propstat>
                <prop><current-user-principal><href>/123/principal/</href></current-user-principal></prop>
                <status>HTTP/1.1 200 OK</status>
              </propstat>
            </response>
          </multistatus>
        `);
      }
      if (url === "https://p42-caldav.icloud.com/123/principal/" && method === "PROPFIND") {
        return xmlResponse(`
          <multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
            <response>
              <href>/123/principal/</href>
              <propstat>
                <prop>
                  <C:calendar-home-set><href>https://p42-caldav.icloud.com/123/calendars/</href></C:calendar-home-set>
                  <C:calendar-user-address-set>
                    <href>mailto:me@icloud.com</href>
                    <href>mailto:peter@poieti.com</href>
                  </C:calendar-user-address-set>
                </prop>
                <status>HTTP/1.1 200 OK</status>
              </propstat>
            </response>
          </multistatus>
        `);
      }
      if (url === "https://p42-caldav.icloud.com/123/calendars/" && method === "PROPFIND") {
        return xmlResponse(`
          <multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:CS="http://calendarserver.org/ns/">
            <response>
              <href>/123/calendars/</href>
              <propstat><prop><resourcetype><collection/></resourcetype></prop><status>HTTP/1.1 200 OK</status></propstat>
            </response>
            <response>
              <href>/123/calendars/home/</href>
              <propstat>
                <prop>
                  <resourcetype><collection/><C:calendar/></resourcetype>
                  <displayname>Personal</displayname>
                  <C:calendar-timezone>BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:Asia/Taipei\r\nEND:VTIMEZONE\r\nEND:VCALENDAR</C:calendar-timezone>
                  <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
                  <current-user-privilege-set><privilege><all/></privilege></current-user-privilege-set>
                </prop>
                <status>HTTP/1.1 200 OK</status>
              </propstat>
            </response>
            <response>
              <href>/123/calendars/work/</href>
              <propstat>
                <prop>
                  <resourcetype><collection/><C:calendar/></resourcetype>
                  <displayname>Work</displayname>
                  <C:calendar-timezone>BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:Asia/Taipei\r\nEND:VTIMEZONE\r\nEND:VCALENDAR</C:calendar-timezone>
                  <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
                  <current-user-privilege-set><privilege><write/></privilege></current-user-privilege-set>
                </prop>
                <status>HTTP/1.1 200 OK</status>
              </propstat>
            </response>
            <response>
              <href>/123/calendars/reminders/</href>
              <propstat>
                <prop>
                  <resourcetype><collection/><C:calendar/></resourcetype>
                  <displayname>Reminders</displayname>
                  <C:supported-calendar-component-set><C:comp name="VTODO"/></C:supported-calendar-component-set>
                </prop>
                <status>HTTP/1.1 200 OK</status>
              </propstat>
            </response>
            <response>
              <href>/123/calendars/holidays/</href>
              <propstat>
                <prop>
                  <resourcetype><collection/><C:calendar/><CS:subscribed/></resourcetype>
                  <displayname>Holidays</displayname>
                  <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
                  <current-user-privilege-set><privilege><read/></privilege></current-user-privilege-set>
                </prop>
                <status>HTTP/1.1 200 OK</status>
              </propstat>
            </response>
          </multistatus>
        `);
      }

      const pathname = new URL(url).pathname;
      if (method === "GET") {
        const hit = stored.get(pathname);
        if (!hit) return new Response("Not Found", { status: 404 });
        return new Response(hit.ics, {
          status: 200,
          headers: { "content-type": "text/calendar; charset=utf-8", etag: hit.etag },
        });
      }
      if (method === "REPORT") {
        const uidMatch = /<c:text-match[^>]*>([^<]+)<\/c:text-match>/i.exec(body);
        const items: string[] = [];
        for (const [path, item] of stored.entries()) {
          if (!path.startsWith(pathname)) continue;
          if (uidMatch && !item.ics.includes(`UID:${uidMatch[1]}`)) continue;
          items.push(`
            <response>
              <href>${path}</href>
              <propstat>
                <prop>
                  <getetag>${item.etag}</getetag>
                  <C:calendar-data>${escapeXml(item.ics)}</C:calendar-data>
                </prop>
                <status>HTTP/1.1 200 OK</status>
              </propstat>
            </response>
          `);
        }
        return xmlResponse(
          `<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">${items.join("")}</multistatus>`
        );
      }

      if (method === "PUT") {
        stored.set(pathname, { etag: `"etag-${stored.size + 1}"`, ics: body });
        return new Response(null, { status: 201 });
      }

      if (method === "DELETE") {
        stored.delete(pathname);
        return new Response(null, { status: 204 });
      }

      throw new Error(`Unexpected CalDAV call: ${method} ${url}`);
    });

    return { stored, calls, fetchMock };
  }

  it("discovers VEVENT calendars, filters out VTODO Reminders, and lists/queries events", async () => {
    const kv = memoryKv();
    const { calls, fetchMock } = mockCaldav();
    const cal = new ICloudCalendar({
      user: "me@icloud.com",
      password: "app-password",
      store: kv,
      fetch: fetchMock as unknown as typeof fetch,
      now: () => Date.parse("2026-12-14T00:00:00Z"),
    });

    const calendars = await cal.listCalendars();
    expect(calendars).toEqual([
      {
        account: "iCloud",
        id: "home",
        summary: "Personal",
        primary: true,
        accessRole: "owner",
        timeZone: "Asia/Taipei",
        selected: true,
      },
      {
        account: "iCloud",
        id: "work",
        summary: "Work",
        primary: false,
        accessRole: "owner",
        timeZone: "Asia/Taipei",
        selected: true,
      },
      {
        account: "iCloud",
        id: "holidays",
        summary: "Holidays",
        primary: false,
        accessRole: "reader",
        selected: true,
      },
    ]);
    // Basic Auth is preserved across the 301 partition redirect.
    const redirectedCall = calls.find((c) => c.url === "https://p42-caldav.icloud.com/");
    expect(redirectedCall?.headers.get("authorization")).toBe(
      `Basic ${btoa("me@icloud.com:app-password")}`
    );

    const listed = await cal.listEvents({
      timeMin: "2026-12-14T00:00:00+08:00",
      timeMax: "2026-12-20T00:00:00+08:00",
    });
    expect(listed.events.map((e) => e.summary)).toEqual(["Dentist", "Partner Sync"]);
    expect(listed.events[0].start).toBe("2026-12-15T14:00:00+08:00");
    expect(listed.events[1].myResponseStatus).toBe("needsAction");

    const filtered = await cal.listEvents({
      timeMin: "2026-12-14T00:00:00+08:00",
      timeMax: "2026-12-20T00:00:00+08:00",
      query: "partner@acme.com",
    });
    expect(filtered.events.map((e) => e.id)).toEqual(["INV-1"]);

    // Verify REPORT included <c:timezone> so floating times expand in +0800 rather than UTC.
    const rangeReport = calls.find((c) => c.method === "REPORT" && c.body.includes("time-range"));
    expect(rangeReport?.body).toContain("<c:timezone>");
    expect(rangeReport?.body).toContain("TZOFFSETTO:+0800");
  });

  it("falls back to UID REPORT (without i;octet collation) when resource filename differs from UID", async () => {
    const kv = memoryKv();
    const { calls, stored, fetchMock } = mockCaldav();
    stored.set("/123/calendars/home/renamed-resource.ics", {
      etag: '"etag-renamed"',
      ics: [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "BEGIN:VEVENT",
        "UID:FOREIGN-UID@other.com",
        "SUMMARY:Imported Invite",
        "DTSTART:20261218T020000Z",
        "DTEND:20261218T030000Z",
        "END:VEVENT",
        "END:VCALENDAR",
      ].join("\r\n"),
    });
    const cal = new ICloudCalendar({
      user: "me@icloud.com",
      password: "app-password",
      store: kv,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const event = await cal.getEvent("home", "FOREIGN-UID@other.com");
    expect(event.summary).toBe("Imported Invite");
    const uidReport = calls.find(
      (c) => c.method === "REPORT" && c.body.includes("FOREIGN-UID@other.com")
    );
    expect(uidReport).toBeDefined();
    expect(uidReport?.body).not.toContain("i;octet");
  });

  it("creates, updates (including KV-only privateNote), responds to, and deletes events", async () => {
    const kv = memoryKv();
    const { calls, stored, fetchMock } = mockCaldav();
    const cal = new ICloudCalendar({
      user: "me@icloud.com",
      password: "app-password",
      store: kv,
      addresses: () => ["peter@poieti.com"],
      fetch: fetchMock as unknown as typeof fetch,
      now: () => Date.parse("2026-12-14T00:00:00Z"),
    });

    const created = await cal.createEvent(
      "primary",
      {
        summary: "Coffee",
        start: "2026-12-16T15:00:00+08:00",
        privateNote: "Secret prep note",
      },
      "none"
    );
    expect(created.account).toBe("iCloud");
    expect(created.calendarId).toBe("home");
    expect(created.privateNote).toBe("Secret prep note");

    // Verify privateNote is NOT written into the .ics payload sent to CalDAV.
    const putCall = calls.find((c) => c.method === "PUT")!;
    expect(putCall.headers.get("schedule-reply")).toBe("F");
    expect(putCall.body).not.toContain("Secret prep note");

    // privateNote-only update updates KV without sending a CalDAV PUT.
    const putCountBefore = calls.filter((c) => c.method === "PUT").length;
    const noted = await cal.updateEvent(
      "home",
      created.id,
      { privateNote: "Updated memo" },
      "none"
    );
    expect(noted.privateNote).toBe("Updated memo");
    expect(calls.filter((c) => c.method === "PUT").length).toBe(putCountBefore);

    // Full update writes back with If-Match.
    const updated = await cal.updateEvent("home", created.id, { location: "Cafe" }, "all");
    expect(updated.location).toBe("Cafe");
    expect(updated.privateNote).toBe("Updated memo");

    // Respond to an invitation on work calendar.
    const responded = await cal.respond("work", "INV-1", "accepted", "Count me in", "all");
    expect(responded.myResponseStatus).toBe("accepted");

    // Delete event removes it from CalDAV and clears KV note.
    const deleted = await cal.deleteEvent("home", created.id, "none");
    expect(deleted).toEqual({
      account: "iCloud",
      calendarId: "home",
      eventId: created.id,
      success: true,
    });
    expect([...stored.keys()].some((k) => k.includes(created.id))).toBe(false);
    expect(JSON.parse(kv.map.get("caldav:notes:v1") ?? "{}")).toEqual({});
  });

  it("computes busy intervals from writable calendars only", async () => {
    const kv = memoryKv();
    const { fetchMock } = mockCaldav();
    const cal = new ICloudCalendar({
      user: "me@icloud.com",
      password: "app-password",
      store: kv,
      fetch: fetchMock as unknown as typeof fetch,
    });

    const result = await cal.busyIntervals({
      timeMin: "2026-12-15T00:00:00+08:00",
      timeMax: "2026-12-16T00:00:00+08:00",
    });
    // Holidays (reader) is excluded; home + work (owner) are included.
    expect(result.calendars.map((c) => c.calendarId).sort()).toEqual(["home", "work"]);
    expect(result.busy).toHaveLength(2);
  });
});
