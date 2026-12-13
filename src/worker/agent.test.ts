import { afterEach, describe, expect, it, vi } from "vitest";
import { importSecretKey, seal } from "@/google/crypto.js";
import { CALENDAR_SCOPE, GMAIL_SCOPE } from "@/google/oauth.js";
import { AgentMcp, type Env } from "@/worker/index.js";
import { PUBLIC_ORIGIN_HEADER } from "@/worker/session.js";

/** An AgentMcp whose MailSession records the requests it receives. */
function entrypoint(vars: Partial<Env> = {}) {
  const received: Request[] = [];
  const named: string[] = [];
  const env = {
    ICLOUD_MAIL_PREFERENCES: "{}",
    ...vars,
    MAIL_SESSION: {
      idFromName(name: string) {
        named.push(name);
        return name;
      },
      get() {
        return {
          async fetch(request: Request) {
            received.push(request);
            return Response.json({ jsonrpc: "2.0", id: 1, result: {} });
          },
        };
      },
    },
  } as unknown as Env;
  return { agent: new AgentMcp({}, env), received, named };
}

const call = (path: string, init: RequestInit = {}) =>
  new Request(`https://agent.internal${path}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
      "Mcp-Protocol-Version": "2025-06-18",
      "Mcp-Session-Id": "session-1",
      "Last-Event-ID": "event-7",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    ...init,
  });

describe("AgentMcp", () => {
  it("passes /mcp to the MailSession with its method, headers and body", async () => {
    const { agent, received, named } = entrypoint();
    const response = await agent.fetch(call("/mcp"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(named).toEqual(["icloud"]);
    const [forwarded] = received;
    expect(forwarded.method).toBe("POST");
    expect(new URL(forwarded.url).pathname).toBe("/mcp");
    for (const [name, value] of [
      ["content-type", "application/json"],
      ["accept", "application/json, text/event-stream"],
      ["mcp-protocol-version", "2025-06-18"],
      ["mcp-session-id", "session-1"],
      ["last-event-id", "event-7"],
    ]) {
      expect(forwarded.headers.get(name)).toBe(value);
    }
    expect(await forwarded.json()).toEqual({ jsonrpc: "2.0", id: 1, method: "tools/list" });
  });

  it("names no OAuth grant, and drops one the caller claims", async () => {
    const { agent, received } = entrypoint();
    const spoofed = call("/mcp");
    spoofed.headers.set("x-mail-oauth-grant", "someone-elses-grant");
    await agent.fetch(spoofed);
    expect(received[0].headers.has("x-mail-oauth-grant")).toBe(false);
  });

  it("builds links on ICLOUD_MAIL_PUBLIC_URL, never on the binding's made-up host", async () => {
    const { agent, received } = entrypoint({
      ICLOUD_MAIL_PUBLIC_URL: "https://icloud-mail.example.workers.dev/",
    });
    const spoofed = call("/mcp");
    spoofed.headers.set(PUBLIC_ORIGIN_HEADER, "https://attacker.example");
    await agent.fetch(spoofed);
    expect(received[0].headers.get(PUBLIC_ORIGIN_HEADER)).toBe(
      "https://icloud-mail.example.workers.dev"
    );
  });

  it("names no origin without ICLOUD_MAIL_PUBLIC_URL, so no tool hands out links", async () => {
    const { agent, received } = entrypoint();
    const spoofed = call("/mcp");
    spoofed.headers.set(PUBLIC_ORIGIN_HEADER, "https://agent.internal");
    await agent.fetch(spoofed);
    expect(received[0].headers.has(PUBLIC_ORIGIN_HEADER)).toBe(false);
  });

  it("answers like the public /mcp to other methods", async () => {
    const { agent, received } = entrypoint();
    const response = await agent.fetch(call("/mcp", { method: "GET", body: null }));
    expect(response.status).toBe(405);
    expect(received).toHaveLength(0);
  });

  it("serves nothing but MCP", async () => {
    const { agent, received } = entrypoint();
    for (const path of ["/", "/mcpx", "/authorize", "/accounts", "/healthz"]) {
      expect((await agent.fetch(call(path))).status, path).toBe(404);
    }
    expect(received).toHaveLength(0);
  });
});

describe("edge Worker fast path for pure Google calls", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  async function edgeSetup() {
    const secret = "0123456789abcdef0123456789abcdef";
    const key = await importSecretKey(secret);
    const sealed = await seal(key, "refresh-tok", "work@gmail.com");
    const kvData = new Map<string, string>([
      [
        "google-accounts:v1",
        JSON.stringify({
          version: 1,
          accounts: [
            {
              email: "work@gmail.com",
              nickname: "work",
              sub: "1",
              scopes: [GMAIL_SCOPE, CALENDAR_SCOPE],
              addedAt: "2026-10-01T00:00:00Z",
              refreshToken: sealed,
            },
          ],
        }),
      ],
    ]);
    const OAUTH_KV = {
      async get(k: string) {
        return kvData.get(k) ?? null;
      },
      async put(k: string, v: string) {
        kvData.set(k, v);
      },
      async delete(k: string) {
        kvData.delete(k);
      },
    };
    vi.stubGlobal("CONNECTOR_VERSION", "0.0.0");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("oauth2.googleapis.com/token")) {
          return Response.json({ access_token: "at-1", expires_in: 3600 });
        }
        if (url.includes("/calendar/v3/users/me/calendarList")) {
          return Response.json({
            items: [{ id: "work@gmail.com", primary: true, selected: true, summary: "Work" }],
          });
        }
        if (url.includes("/gmail/v1/users/me/labels")) {
          return Response.json({ labels: [{ id: "INBOX", name: "INBOX", type: "system" }] });
        }
        if (url.includes("/gmail/v1/users/me/messages/m1")) {
          return Response.json({
            id: "m1",
            threadId: "t1",
            labelIds: ["INBOX"],
            payload: {
              mimeType: "text/plain",
              headers: [
                { name: "From", value: "Amy <amy@example.com>" },
                { name: "To", value: "work@gmail.com" },
                { name: "Subject", value: "Edge test" },
              ],
              body: { data: Buffer.from("Direct from edge!").toString("base64url") },
            },
          });
        }
        if (url.includes("/gmail/v1/users/me/messages?")) {
          return Response.json({ messages: [] });
        }
        throw new Error(`Unexpected edge fetch: ${url}`);
      })
    );
    return entrypoint({
      OAUTH_KV: OAUTH_KV as never,
      GOOGLE_CLIENT_ID: "cid",
      GOOGLE_CLIENT_SECRET: "csec",
      CONNECTOR_SECRET_KEY: secret,
    });
  }

  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    call("/mcp", {
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });

  it("handles pure Google Calendar and Gmail calls at the edge without touching MAIL_SESSION DO", async () => {
    const { agent, received } = await edgeSetup();

    const calRes = await agent.fetch(
      rpc("tools/call", { name: "calendar_list_calendars", arguments: {} })
    );
    expect(calRes.status).toBe(200);
    const calBody = (await calRes.json()) as any;
    expect(JSON.parse(calBody.result.content[0].text).calendars[0].id).toBe("work@gmail.com");
    expect(received).toHaveLength(0);

    const readRes = await agent.fetch(
      rpc("tools/call", { name: "mail_read", arguments: { id: "gmail:m:work@gmail.com:m1" } })
    );
    expect(readRes.status).toBe(200);
    const readBody = (await readRes.json()) as any;
    expect(JSON.parse(readBody.result.content[0].text).body).toBe("Direct from edge!");
    expect(received).toHaveLength(0);

    // Pure Gmail search by nickname also runs directly at the edge.
    const searchRes = await agent.fetch(
      rpc("tools/call", { name: "mail_search", arguments: { accounts: ["work"], unread: true } })
    );
    expect(searchRes.status).toBe(200);
    expect(received).toHaveLength(0);
  });

  it("still forwards iCloud, mixed-account, and tools/list calls to MAIL_SESSION DO", async () => {
    const { agent, received } = await edgeSetup();

    await agent.fetch(rpc("tools/list"));
    await agent.fetch(
      rpc("tools/call", { name: "mail_search", arguments: { accounts: ["iCloud"] } })
    );
    await agent.fetch(rpc("tools/call", { name: "mail_search", arguments: { unread: true } }));
    // Malformed gmail:* IDs must not route to the edge Worker.
    await agent.fetch(rpc("tools/call", { name: "mail_read", arguments: { id: "gmail:bad" } }));
    expect(received).toHaveLength(4);
  });

  it("resets edgeGoogleAccounts manageUrl for binding calls and isolates secret key rotation", async () => {
    const { edgeGoogleAccounts } = await import("./accounts.js");
    const kv = new Map<string, string>();
    const OAUTH_KV = {
      get: async (k: string) => kv.get(k) ?? null,
      put: async (k: string, v: string) => {
        kv.set(k, v);
      },
      delete: async (k: string) => {
        kv.delete(k);
      },
      list: async () => ({ keys: [] }),
    };
    const baseEnv = {
      OAUTH_KV: OAUTH_KV as never,
      GOOGLE_CLIENT_ID: "cid",
      GOOGLE_CLIENT_SECRET: "csec-1",
      CONNECTOR_SECRET_KEY: Buffer.alloc(32, 1).toString("base64"),
    } as never;

    const first = edgeGoogleAccounts(baseEnv, "https://public.example");
    expect(first?.manageUrl).toBe("https://public.example/accounts");
    const viaBinding = edgeGoogleAccounts(baseEnv, undefined);
    expect(viaBinding).toBe(first);
    expect(viaBinding?.manageUrl).toBe("/accounts");

    // Rotating a same-length secret produces a fresh GoogleAccounts instance.
    const rotatedEnv = {
      ...(baseEnv as object),
      CONNECTOR_SECRET_KEY: Buffer.alloc(32, 2).toString("base64"),
    } as never;
    const rotated = edgeGoogleAccounts(rotatedEnv, undefined);
    expect(rotated).not.toBe(first);
  });

  it("merges iCloud CalDAV and Google calendars directly at the edge when iCloud creds are set", async () => {
    const secret = "0123456789abcdef0123456789abcdef";
    const key = await importSecretKey(secret);
    const sealed = await seal(key, "refresh-tok", "work@gmail.com");
    const kvData = new Map<string, string>([
      [
        "google-accounts:v1",
        JSON.stringify({
          version: 1,
          accounts: [
            {
              email: "work@gmail.com",
              nickname: "work",
              sub: "1",
              scopes: [GMAIL_SCOPE, CALENDAR_SCOPE],
              addedAt: "2026-10-01T00:00:00Z",
              refreshToken: sealed,
            },
          ],
        }),
      ],
      [
        "caldav:home:v1:me@icloud.com",
        JSON.stringify({
          homeUrl: "https://p42-caldav.icloud.com/123/calendars/",
          userAddresses: ["me@icloud.com"],
        }),
      ],
    ]);
    const OAUTH_KV = {
      async get(k: string) {
        return kvData.get(k) ?? null;
      },
      async put(k: string, v: string) {
        kvData.set(k, v);
      },
      async delete(k: string) {
        kvData.delete(k);
      },
    };
    vi.stubGlobal("CONNECTOR_VERSION", "0.0.0");
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("oauth2.googleapis.com/token")) {
          return Response.json({ access_token: "at-1", expires_in: 3600 });
        }
        if (url.includes("/calendar/v3/users/me/calendarList")) {
          return Response.json({
            items: [{ id: "work@gmail.com", primary: true, selected: true, summary: "Work" }],
          });
        }
        if (url === "https://p42-caldav.icloud.com/123/calendars/") {
          return new Response(
            `<multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">
              <response>
                <href>/123/calendars/home/</href>
                <propstat>
                  <prop>
                    <resourcetype><collection/><C:calendar/></resourcetype>
                    <displayname>Personal</displayname>
                    <C:supported-calendar-component-set><C:comp name="VEVENT"/></C:supported-calendar-component-set>
                  </prop>
                  <status>HTTP/1.1 200 OK</status>
                </propstat>
              </response>
            </multistatus>`,
            { status: 207 }
          );
        }
        throw new Error(`Unexpected edge fetch: ${url}`);
      })
    );
    const { agent, received } = entrypoint({
      OAUTH_KV: OAUTH_KV as never,
      GOOGLE_CLIENT_ID: "cid",
      GOOGLE_CLIENT_SECRET: "csec",
      CONNECTOR_SECRET_KEY: secret,
      APPLE_MAIL_MCP_IMAP_ACCOUNT: "iCloud",
      APPLE_MAIL_MCP_IMAP_USER: "me@icloud.com",
      APPLE_MAIL_MCP_IMAP_PASSWORD: "app-password",
    });

    const calRes = await agent.fetch(
      rpc("tools/call", { name: "calendar_list_calendars", arguments: {} })
    );
    expect(calRes.status).toBe(200);
    const calBody = (await calRes.json()) as any;
    const calendars = JSON.parse(calBody.result.content[0].text).calendars;
    expect(calendars.map((c: any) => `${c.account}:${c.id}`)).toEqual([
      "iCloud:home",
      "work@gmail.com:work@gmail.com",
    ]);
    expect(received).toHaveLength(0);
  });
});

it("uses persisted iCloud settings or SMTP seeds and never routes by signature keys", async () => {
  const { edgeICloudCalendar } = await import("./accounts.js");
  const get = vi.fn().mockResolvedValue(null);
  const env = {
    OAUTH_KV: { get },
    APPLE_MAIL_MCP_IMAP_USER: "me@example.com",
    APPLE_MAIL_MCP_IMAP_PASSWORD: "test",
    APPLE_MAIL_MCP_SMTP_USER: "smtp@example.com",
    APPLE_MAIL_MCP_SMTP_FROM: "from@example.com",
    APPLE_MAIL_MCP_SMTP_ALLOWED_FROM: "alias@example.com",
    ICLOUD_MAIL_PREFERENCES: JSON.stringify({ signatures: { "other@gmail.com": "external" } }),
  };
  const load = async () => (await edgeICloudCalendar(env as never))!.addresses();
  expect(await load()).toEqual(["smtp@example.com", "from@example.com", "alias@example.com"]);
  expect(get).toHaveBeenCalledWith("settings:v1");
  get.mockResolvedValue(
    JSON.stringify({
      version: 1,
      primaryAddress: "saved@example.com",
      addresses: ["saved@example.com"],
      signatures: { "other@gmail.com": "external" },
    })
  );
  await load();
  expect(get).toHaveBeenCalledTimes(1);
  const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 61000);
  try {
    expect(await load()).toEqual(["saved@example.com"]);
  } finally {
    now.mockRestore();
  }
});
