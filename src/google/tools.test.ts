import { it, expect, vi } from "vitest";
import { registerGoogleTools } from "./tools.js";
import { NoGoogleAccounts } from "./accounts.js";
import { Calendar } from "./calendar.js";

const range = {
  timeMin: "2026-12-14T00:00:00Z",
  timeMax: "2026-12-15T00:00:00Z",
  calendarIds: ["primary"],
};
function setup() {
  const handlers = new Map();
  const google = {
    resolveAll: vi.fn().mockResolvedValue(["work@example.com"]),
    request: vi.fn().mockResolvedValue({
      items: [{ id: "primary", accessRole: "owner", selected: true }],
      calendars: {
        primary: { busy: [{ start: range.timeMin, end: "2026-12-14T01:00:00Z" }] },
        other: { errors: [{ reason: "forbidden" }] },
      },
    }),
  };
  const cloud = {
    accountName: "iCloud",
    createEvent: vi.fn().mockResolvedValue({ id: "one" }),
    listCalendars: vi.fn(),
    busyIntervals: vi.fn().mockResolvedValue({ busy: [], calendars: [] }),
  };
  registerGoogleTools(
    {
      registerTool: (name: string, _config: unknown, fn: unknown) => handlers.set(name, fn),
    } as never,
    { google: google as never, icloudCalendar: cloud as never }
  );
  const call = async (name: string, args: unknown) =>
    (await handlers.get(name)(args)).content[0].text;
  return { google, cloud, call };
}
it("does not redirect reads or writes during Google discovery failures", async () => {
  const { google, cloud, call } = setup();
  google.resolveAll.mockRejectedValue(new Error("KV unavailable"));
  expect(await call("calendar_create_event", { start: range.timeMin })).toContain("KV unavailable");
  expect(await call("calendar_list_calendars", {})).toContain("KV unavailable");
  expect(cloud.createEvent).not.toHaveBeenCalled();
  expect(cloud.listCalendars).not.toHaveBeenCalled();
  google.resolveAll.mockRejectedValue(new NoGoogleAccounts("No Google account is linked."));
  expect(JSON.parse(await call("calendar_create_event", { start: range.timeMin }))).toEqual({
    id: "one",
  });
});
it("withholds free windows for Google and unified results with partial failures", async () => {
  const { google, call, cloud } = setup();
  const calendar = new Calendar(google as never);
  for (const result of [
    await calendar.findFreeTime(["work@example.com"], range),
    JSON.parse(await call("calendar_find_free_time", { ...range, calendarIds: undefined })),
  ]) {
    expect(result).toMatchObject({
      incomplete: true,
      error: expect.stringMatching(/incomplete/i),
      free: [],
    });
    expect(result.busy).toHaveLength(1);
    expect(result.calendars[1].error).toBe("forbidden");
  }
  cloud.busyIntervals.mockRejectedValue(new Error("CalDAV offline"));
  google.resolveAll.mockResolvedValue([]);
  const result = JSON.parse(
    await call("calendar_find_free_time", { ...range, calendarIds: undefined })
  );
  expect(result).toMatchObject({
    incomplete: true,
    free: [],
    calendars: [{ error: "CalDAV offline" }],
  });
});
