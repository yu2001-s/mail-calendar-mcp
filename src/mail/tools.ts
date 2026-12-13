/**
 * One set of mail tools for the iCloud account and every linked Gmail
 * account. Each ID names its account (see ids.ts), so a message found in one
 * account is read, answered and moved there without an account argument, and
 * a draft's from address picks the account it is sent from.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { ImapFlow, MessageStructureObject } from "imapflow";
import { detectMimeType } from "nodemailer/lib/mime-funcs/mime-types.js";
import { z } from "zod";
import { GoogleApiError, type GoogleAccounts } from "../google/accounts.js";
import {
  Gmail,
  MAX_ATTACHMENT_BYTES,
  nameAndAddress,
  tidyText,
  type AttachmentInput,
} from "../google/gmail.js";
import type { ConnectorContext } from "../icloud/context.js";
import {
  addressDisplayName,
  addressesIn,
  applyDisplayName,
  applySettingsUpdate,
  applySignature,
  displayNameFor,
  mergeDiscovered,
  sameAddress,
} from "../icloud/settings.js";
import { applySignatureToMail } from "../icloud/signature.js";
import { nullAsAbsent, registerTool, toolResult, type ToolAnnotations } from "../mcp/tooling.js";
import {
  uploadRefShape,
  withUploads,
  type UploadedFile,
  type UploadRef,
  type Uploads,
} from "../mcp/uploads.js";
import {
  decodeImapId,
  encodeImapId,
  imapCreateMailbox,
  imapDeleteMailbox,
  imapDeleteMessageById,
  imapFetchAttachment,
  imapFlagMessage,
  imapMarkRead,
  imapMarkUnread,
  imapMoveMessageById,
  imapReadMessage,
  imapReadMessagesOnClient,
  imapRenameMailbox,
  imapScanHeaders,
  imapUnflagMessage,
  type ImapOpResult,
} from "../services/imapClient.js";
import type { ImapDraftResult } from "../services/imapDraftManager.js";
import { splitAddresses, type MimeDraftAttachment } from "../services/mimeDraft.js";
import { editedContent, FORWARD_INTRO } from "../services/quotedContent.js";
import { withSubjectPrefix } from "../services/replyForward.js";
import { resolveSmtpConfig, type SmtpSession } from "../services/smtpMailer.js";
import type { AttachmentInput as InlineAttachment, Draft, MessageResource } from "../types.js";
import { escapeHtml } from "../utils/escapeHtml.js";
import { htmlToText } from "../utils/htmlText.js";
import { decodePartPreview } from "../utils/mimeParse.js";
import { findConversation } from "./conversation.js";
import { attachmentId, draftId, gmailId, messageId, parseGmailId, readableId } from "./ids.js";
import {
  gmailQuery,
  imapCriteria,
  imapFolderPaths,
  mailboxSpecial,
  specialFolder,
  type Mailbox,
  type MailQuery,
} from "./query.js";

/** How long discovered sending addresses are trusted before Sent is scanned again. */
const DISCOVERY_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** How long the iCloud IMAP mailbox list is cached before re-running LIST. */
const ICLOUD_MAILBOXES_TTL_MS = 5 * 60 * 1000;
/** How long Gmail label names are cached per GoogleAccounts instance. */
const GMAIL_LABELS_TTL_MS = 10 * 60 * 1000;
const DEFAULT_BODY_CHARS = 20000;

const icloudMailboxCaches = new WeakMap<ConnectorContext, { at: number; boxes: Mailbox[] }>();
const gmailLabelCaches = new WeakMap<
  GoogleAccounts,
  Map<string, { at: number; promise: Promise<Map<string, string>> }>
>();
/** Most drafts one mail_create_draft or mail_send takes; a batch must finish within a tool call. */
const MAX_BATCH = 20;
/**
 * How long after the last send of a batch starts its inbox is checked for
 * bounces. Measured from iCloud, a bounce reached the inbox 3 to 14 s after
 * its send; a check 6 s after missed one.
 */
const BOUNCE_WAIT_MS = 10000;
/** Delivery reports read per account, and how much of each. */
const REPORTS_CHECKED = 20;
const REPORT_BYTES = 64 * 1024;
/** Slack between this Worker's clock and the mail server's. */
const CLOCK_SKEW_MS = 60 * 1000;

/** What the mail tools do; part of the server instructions. */
export function mailInstructions(primaryAddress?: string): string {
  const sender = primaryAddress
    ? `by default ${primaryAddress} (iCloud, whose inbox also receives custom-domain mail)`
    : "by default the account's own address";
  return `mail_* tools work alike for the iCloud account and every linked Gmail account. Every ID names its account, so follow-up calls take no account; mail_search, mail_list_drafts and mail_list_folders cover every account unless given accounts. mail_create_draft saves a new message, a reply (replyTo) or a forward (forward); its from address picks the account, ${sender}. mail_update_draft edits a draft, and mail_send sends one with its current revision. For a batch of different messages, mail_create_draft takes messages and mail_send takes drafts, so a batch is two calls. Saved signatures are added to drafts. mail_update marks, flags, labels and moves messages. Before saying where a conversation stands, read it with mail_read thread: true, which includes your sent replies, and go by its last message.`;
}

export interface MailServices {
  icloud?: ConnectorContext;
  google?: GoogleAccounts;
  gmail?: Gmail;
  uploads?: Uploads;
  /** How long a batch send waits before looking for bounces; tests use 0. */
  bounceWaitMs?: number;
}

type Account = { kind: "icloud"; name: string } | { kind: "gmail"; name: string };

/** One message as a search result, the same for every account. */
interface MailRow {
  messageId?: string;
  id: string;
  threadId?: string;
  account: string;
  folder?: string;
  labels?: string[];
  /** Gmail's inbox tab: primary, promotions, social, updates or forums. */
  category?: string;
  date?: string;
  from: string;
  to: string[];
  cc?: string[];
  subject: string;
  snippet?: string;
  unread: boolean;
  flagged: boolean;
  error?: string;
}

const HIDDEN_LABELS = new Set(["UNREAD", "STARRED", "DRAFT", "CHAT"]);

function addresses(list?: Array<{ name?: string; address?: string }>): string[] {
  return (list ?? [])
    .filter((item) => item.address)
    .map((item) => (item.name ? `${item.name} <${item.address}>` : item.address!));
}

/** A header address as every account shows it: `Name <address>`, or the bare address. */
export function displayAddress(value: string): string {
  const { name, address } = nameAndAddress(value);
  return name ? `${name} <${address}>` : address;
}

function displayAddresses(list: string[] | undefined): string[] {
  return (list ?? []).map(displayAddress);
}

/** Gmail's inbox tab for a message, by the name Gmail shows. */
function gmailCategory(labels: string[]): string | undefined {
  const id = labels.find((label) => label.startsWith("CATEGORY_"));
  if (!id) return undefined;
  const name = id.slice("CATEGORY_".length).toLowerCase();
  return name === "personal" ? "primary" : name;
}

/** A Message-ID as it appears anywhere: without angle brackets, lowercase. */
function bareMessageId(value: string): string {
  return value.trim().replace(/^<|>$/g, "").toLowerCase();
}

/** Every recipient of a sent row, as bare lowercase addresses. */
function recipientsOf(row: { to?: string[]; cc?: string[]; bcc?: string[] }): string[] {
  return [...(row.to ?? []), ...(row.cc ?? []), ...(row.bcc ?? [])].map((value) =>
    nameAndAddress(value).address.toLowerCase()
  );
}

/**
 * Why a delivery report says the message failed: its Diagnostic-Code, else
 * the lines that name the recipient.
 */
export function bounceReason(text: string, recipients: string[]): string {
  const unfolded = text.replace(/\r?\n[ \t]+/g, " ");
  const diagnostic = unfolded.match(/^Diagnostic-Code:[ \t]*(?:[\w-]+;[ \t]*)?(.+)$/im)?.[1];
  if (diagnostic) return snippetOf(diagnostic, 300);
  const lines = unfolded.split(/\r?\n/);
  const at = lines.findIndex(
    (line) =>
      !/^(?:to|cc|bcc):/i.test(line) &&
      recipients.some((address) => line.toLowerCase().includes(address))
  );
  return (at < 0 ? "" : snippetOf(lines.slice(at, at + 3).join(" "), 300)) || "Delivery failed.";
}

/** The start of a body, on one line, as a list shows it. */
function snippetOf(text: string, max = 200): string {
  const line = text.replace(/\s+/g, " ").trim();
  return line.length > max ? `${line.slice(0, max)}…` : line;
}

interface TextPart {
  part: string;
  type: string;
  encoding?: string;
  parameters?: Record<string, string>;
}

/** The part a message's snippet comes from: its first text/plain, else text/html, not attached. */
export function previewPart(structure: MessageStructureObject | undefined): TextPart | undefined {
  const leaves = (node: MessageStructureObject | undefined): TextPart[] =>
    !node
      ? []
      : node.childNodes?.length
        ? node.childNodes.flatMap(leaves)
        : /^text\/(plain|html)$/i.test(node.type ?? "") && node.disposition !== "attachment"
          ? // A single-part message's body is part 1.
            [{ ...node, part: node.part ?? "1" }]
          : [];
  const parts = leaves(structure);
  return parts.find((part) => part.type.toLowerCase() === "text/plain") ?? parts[0];
}

function bounded(text: string, max: number): { body: string; bodyTruncated?: true } {
  return text.length > max ? { body: text.slice(0, max), bodyTruncated: true } : { body: text };
}

function textAsHtml(text: string): string {
  return escapeHtml(text).replace(/\r?\n/g, "<br>");
}

function bodyHtml(html: string): string {
  return html.match(/<body\b[^>]*>([\s\S]*)<\/body\s*>/i)?.[1] ?? html;
}

function encodeCursor(positions: Record<string, string | number>): string {
  return Buffer.from(JSON.stringify(positions)).toString("base64url");
}

function decodeCursor(cursor: string): Record<string, string | number> {
  try {
    const value = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    if (value && typeof value === "object") return value;
  } catch {
    // Reported below.
  }
  throw new Error("Use the nextCursor of a previous mail_search.");
}

export function registerMailTools(server: McpServer, services: MailServices): void {
  const { icloud, google, uploads } = services;
  const gmail = google
    ? (services.gmail ??
      new Gmail(google, {
        displayName: (address) => icloud && addressDisplayName(icloud.settings, address),
      }))
    : undefined;
  const icloudAccount: Account | undefined = icloud && { kind: "icloud", name: icloud.account };

  function tool(
    name: string,
    description: string,
    inputSchema: z.ZodRawShape,
    kind: "read" | "write" | "destructive",
    fn: (args: any) => Promise<unknown>
  ) {
    const annotations: ToolAnnotations = {
      readOnlyHint: kind === "read",
      destructiveHint: kind === "destructive",
      idempotentHint: kind === "read",
      openWorldHint: true,
    };
    // Only iCloud IMAP/SMTP/settings operations acquire icloud.serialize(); pure Gmail calls run concurrently.
    registerTool(server, name, { description, inputSchema, annotations }, (args) =>
      toolResult(() => fn(args))
    );
  }

  function needIcloud(): ConnectorContext {
    if (!icloud) throw new Error("No iCloud account is configured.");
    return icloud;
  }

  /** Run an iCloud IMAP/SMTP/settings operation inside the iCloud serialization lock with fresh settings. */
  function runIcloud<T>(fn: (ctx: ConnectorContext) => Promise<T>): Promise<T> {
    const ctx = needIcloud();
    return ctx.serialize(async () => {
      await ctx.refresh();
      return fn(ctx);
    });
  }

  /** Refresh cached iCloud settings without taking the IMAP serialization lock (for Gmail signatures/names). */
  async function refreshSettings(): Promise<void> {
    if (icloud) await icloud.refresh();
  }

  function needGmail(): { google: GoogleAccounts; gmail: Gmail } {
    if (!google || !gmail) throw new Error("No Google account is linked.");
    return { google, gmail };
  }

  async function gmailAccounts(): Promise<string[]> {
    return google ? google.resolveAll(undefined, "gmail").catch(() => []) : [];
  }

  /** The accounts named, or every mail account. */
  async function mailAccounts(names?: string[]): Promise<Account[]> {
    if (!names?.length) {
      const all: Account[] = icloudAccount ? [icloudAccount] : [];
      for (const name of await gmailAccounts()) all.push({ kind: "gmail", name });
      if (!all.length) {
        throw new Error(
          google
            ? `No mail account is set up yet; link Gmail accounts at ${google.manageUrl}.`
            : "No mail account is set up."
        );
      }
      return all;
    }
    if (icloud) await refreshSettings();
    const found: Account[] = [];
    for (const name of names) {
      const isIcloud =
        icloud &&
        (sameAddress(name, icloud.account) ||
          name.trim().toLowerCase() === "icloud" ||
          icloud.settings.addresses.some((address) => sameAddress(address, name)));
      const account: Account = isIcloud
        ? icloudAccount!
        : { kind: "gmail", name: await needGmail().google.resolve(name, "gmail") };
      if (!found.some((item) => item.name === account.name)) found.push(account);
    }
    return found;
  }

  /** The account an ID belongs to; a Gmail account must still be linked. */
  async function accountOf(id: string): Promise<Account> {
    const parsed = parseGmailId(id);
    if (parsed) {
      return { kind: "gmail", name: await needGmail().google.resolve(parsed.account, "gmail") };
    }
    if (/^(imap|apple-draft):/.test(id)) {
      needIcloud();
      return icloudAccount!;
    }
    throw new Error("Use an ID returned by the mail_* tools.");
  }

  /** Whether `address` sends as `account`: an iCloud sending address, or a Gmail send-as. */
  async function sendsAs(account: Account, address: string): Promise<boolean> {
    if (account.kind === "icloud") {
      await refreshSettings();
      return needIcloud().settings.addresses.some((item) => sameAddress(item, address));
    }
    const list = await needGmail().gmail.sendAs(account.name);
    return list.some((item) => sameAddress(item.sendAsEmail, address));
  }

  /** The account a new draft from `from` goes out of. */
  async function senderAccount(from?: string): Promise<Account> {
    if (!from) {
      if (icloudAccount) return icloudAccount;
      const emails = await gmailAccounts();
      if (emails.length === 1) return { kind: "gmail", name: emails[0] };
      throw new Error(`Several accounts can send; give from, one of: ${emails.join(", ")}.`);
    }
    if (icloudAccount && (await sendsAs(icloudAccount, from))) return icloudAccount;
    const emails = await gmailAccounts();
    const own = emails.find((email) => sameAddress(email, from));
    if (own) return { kind: "gmail", name: own };
    for (const email of emails) {
      if (await sendsAs({ kind: "gmail", name: email }, from))
        return { kind: "gmail", name: email };
    }
    throw new Error(`${from} is not a sending address of any account; list_accounts lists them.`);
  }

  /** The iCloud sending address `selector` names, or the primary one. */
  function icloudSender(selector?: string): string {
    const settings = needIcloud().settings;
    const address = settings.addresses.find((item) =>
      sameAddress(item, selector ?? settings.primaryAddress)
    );
    if (!address) throw new Error(`"${selector}" is not an iCloud sending address.`);
    return address;
  }

  /** Every Gmail address that can send, for signatures. */
  async function gmailAddresses(): Promise<string[]> {
    if (!gmail) return [];
    const lists = await Promise.all(
      (await gmailAccounts()).map(async (email) => [
        email,
        ...(await gmail.sendAs(email).catch(() => [])).map((item) => item.sendAsEmail),
      ])
    );
    return lists.flat();
  }

  function applySigned<T extends { body?: string; htmlBody?: string | null }>(
    mail: T,
    from: string,
    includeSignature?: boolean
  ): { mail: T; signature?: string } {
    const preferences = icloud?.settings ?? { signatures: {} };
    const result = applySignatureToMail({ ...mail, from, includeSignature }, preferences, from);
    return { mail: result.mail as unknown as T, signature: result.signature };
  }

  // ---------------------------------------------------------------- Views

  function labelNames(account: string): Promise<Map<string, string>> {
    const { google: g, gmail: gm } = needGmail();
    let cache = gmailLabelCaches.get(g);
    if (!cache) {
      cache = new Map();
      gmailLabelCaches.set(g, cache);
    }
    const now = Date.now();
    const cached = cache.get(account);
    if (cached && now - cached.at < GMAIL_LABELS_TTL_MS) return cached.promise;
    const promise = gm
      .listLabels(account)
      .then(
        (list) =>
          new Map<string, string>(
            list.labels.map((label: { id: string; name: string }) => [label.id, label.name])
          )
      )
      .catch(() => {
        if (cache?.get(account)?.promise === promise) cache.delete(account);
        return new Map<string, string>();
      });
    cache.set(account, { at: now, promise });
    return promise;
  }

  function invalidateGmailLabels(account: string): void {
    if (google) gmailLabelCaches.get(google)?.delete(account);
  }

  function shownLabels(ids: string[], names: Map<string, string>): string[] {
    return ids
      .filter((id) => !HIDDEN_LABELS.has(id) && !id.startsWith("CATEGORY_"))
      .map((id) => names.get(id) ?? id);
  }

  function gmailRow(account: string, view: any, names: Map<string, string>): MailRow {
    const labels: string[] = view.labelIds ?? [];
    const cc = displayAddresses(view.ccRecipients);
    const category = gmailCategory(labels);
    return {
      id: gmailId("message", account, view.id),
      threadId: gmailId("thread", account, view.threadId),
      messageId: view.messageId,
      account,
      labels: shownLabels(labels, names),
      ...(category && { category }),
      date: view.date,
      from: view.sender ? displayAddress(view.sender) : "",
      to: displayAddresses(view.toRecipients),
      ...(cc.length && { cc }),
      subject: view.subject ?? "",
      snippet: view.snippet,
      unread: labels.includes("UNREAD"),
      flagged: labels.includes("STARRED"),
    };
  }

  function gmailMessage(account: string, view: any, names: Map<string, string>) {
    const row: Partial<MailRow> = gmailRow(account, view, names);
    delete row.snippet;
    const bcc = displayAddresses(view.bccRecipients);
    return {
      ...row,
      ...(bcc.length && { bcc }),
      viewUrl: view.viewUrl,
      body: view.plaintextBody ?? "",
      ...(view.bodyTruncated && { bodyTruncated: true }),
      ...(view.htmlBody && { htmlBody: view.htmlBody }),
      attachments: (view.attachments ?? []).map((item: any) => ({
        ...(item.attachmentId && {
          id: gmailId("attachment", account, `${view.id}:${item.attachmentId}`),
        }),
        name: item.filename,
        mimeType: item.mimeType,
        size: item.size,
      })),
    };
  }

  function gmailDraft(account: string, view: any) {
    const cc = displayAddresses(view.ccRecipients);
    const bcc = displayAddresses(view.bccRecipients);
    const listed = view.plaintextBody === undefined;
    return {
      draftId: gmailId("draft", account, view.id),
      revision: view.messageId,
      account,
      viewUrl: view.viewUrl,
      ...(view.date && { date: view.date }),
      from: view.sender ? displayAddress(view.sender) : "",
      to: displayAddresses(view.toRecipients),
      ...(cc.length && { cc }),
      ...(bcc.length && { bcc }),
      subject: view.subject ?? "",
      ...(listed && view.snippet && { snippet: view.snippet }),
      ...(!listed && { body: view.plaintextBody }),
      ...(view.attachments?.length && {
        attachments: view.attachments.map((item: any) => item.filename),
      }),
    };
  }

  function icloudDraft(draft: Draft, full = true) {
    return {
      draftId: draft.draftId,
      revision: draft.revision,
      account: needIcloud().account,
      ...(draft.updatedAt && { date: draft.updatedAt }),
      from: displayAddress(draft.from),
      to: displayAddresses(draft.to),
      ...(draft.cc.length && { cc: displayAddresses(draft.cc) }),
      ...(draft.bcc.length && { bcc: displayAddresses(draft.bcc) }),
      subject: draft.subject,
      ...(!full && draft.body.trim() && { snippet: snippetOf(draft.body) }),
      ...(full && { body: draft.body }),
      ...(full && draft.htmlBody && { htmlBody: draft.htmlBody }),
      ...(draft.attachments?.length && {
        attachments: draft.attachments.map((item) => item.name),
      }),
      ...(draft.deliveryState &&
        draft.deliveryState !== "draft" && { deliveryState: draft.deliveryState }),
    };
  }

  function icloudDraftResult(result: ImapDraftResult) {
    if (!result.success || !result.draft) throw new Error(result.error ?? "The draft failed.");
    return { ...icloudDraft(result.draft), ...(result.warning && { warning: result.warning }) };
  }

  async function gmailDraftById(account: string, id: string) {
    return gmailDraft(account, await needGmail().gmail.getDraft(account, id, "PLAIN_TEXT"));
  }

  // ---------------------------------------------------------------- iCloud helpers

  async function icloudMailboxesOnClient(
    ctx: ConnectorContext,
    client: ImapFlow
  ): Promise<Mailbox[]> {
    const cached = icloudMailboxCaches.get(ctx);
    if (cached && Date.now() - cached.at < ICLOUD_MAILBOXES_TTL_MS) return cached.boxes;
    const boxes = (await client.list()) as Mailbox[];
    icloudMailboxCaches.set(ctx, { at: Date.now(), boxes });
    return boxes;
  }

  function invalidateIcloudMailboxes(ctx: ConnectorContext): void {
    icloudMailboxCaches.delete(ctx);
  }

  async function icloudMailboxes(ctx: ConnectorContext): Promise<Mailbox[]> {
    const cached = icloudMailboxCaches.get(ctx);
    if (cached && Date.now() - cached.at < ICLOUD_MAILBOXES_TTL_MS) return cached.boxes;
    return ctx.withImap((client) => icloudMailboxesOnClient(ctx, client));
  }

  async function icloudFolderPath(ctx: ConnectorContext, folder: string): Promise<string> {
    return imapFolderPaths(await icloudMailboxes(ctx), folder)[0];
  }

  async function searchIcloud(query: MailQuery, limit: number, offset: number) {
    return runIcloud((ctx) =>
      ctx.withImap(async (client) => {
        const paths = imapFolderPaths(await icloudMailboxesOnClient(ctx, client), query.folder);
        const criteria = imapCriteria(query);
        const found: Array<{ row: MailRow; path: string; uid: number; text?: TextPart }> = [];
        let total = 0;
        const singleFolder = paths.length === 1;
        let snippetsLoaded = false;
        for (const path of paths) {
          const lock = await client.getMailboxLock(path);
          try {
            const uids = await client.search(criteria, { uid: true });
            const matched = Array.isArray(uids) ? uids : [];
            total += matched.length;
            // UIDs grow with arrival, so the newest are last.
            const recent = matched.slice(-(offset + limit));
            if (!recent.length) continue;
            for await (const message of client.fetch(
              recent.join(","),
              { envelope: true, flags: true, bodyStructure: true },
              { uid: true }
            )) {
              const envelope = message.envelope ?? {};
              const cc = addresses(envelope.cc);
              found.push({
                row: {
                  id: encodeImapId(ctx.account, path, message.uid),
                  account: ctx.account,
                  folder: path,
                  messageId: envelope.messageId,
                  date: envelope.date ? new Date(envelope.date).toISOString() : undefined,
                  from: addresses(envelope.from)[0] ?? "",
                  to: addresses(envelope.to),
                  ...(cc.length && { cc }),
                  subject: envelope.subject || "(no subject)",
                  unread: !message.flags?.has("\\Seen"),
                  flagged: message.flags?.has("\\Flagged") ?? false,
                },
                path,
                uid: message.uid,
                text: previewPart(message.bodyStructure),
              });
            }
            if (singleFolder) {
              // Single-pass snippet fetch while this mailbox lock is already held (saves a SELECT round-trip).
              found.sort((a, b) => (b.row.date ?? "").localeCompare(a.row.date ?? ""));
              const page = found.slice(offset, offset + limit);
              await addSnippets(client, new Map(page.map((item) => [item.uid, item]))).catch(
                () => undefined
              );
              snippetsLoaded = true;
            }
          } finally {
            lock.release();
          }
        }
        if (!snippetsLoaded) {
          found.sort((a, b) => (b.row.date ?? "").localeCompare(a.row.date ?? ""));
        }
        const page = found.slice(offset, offset + limit);
        if (!snippetsLoaded) {
          // Snippets only for the rows returned, not every candidate of every folder.
          for (const path of new Set(page.map((item) => item.path))) {
            const lock = await client.getMailboxLock(path);
            try {
              const rows = page.filter((item) => item.path === path);
              await addSnippets(client, new Map(rows.map((item) => [item.uid, item]))).catch(
                () => undefined
              );
            } finally {
              lock.release();
            }
          }
        }
        return {
          messages: page.map((item) => item.row),
          next: offset + limit < total ? offset + limit : undefined,
        };
      })
    );
  }

  /**
   * Give search rows a snippet, as Gmail's have, from the first bytes of each
   * message's text part: one partial fetch per part number, peeking so
   * nothing is marked read.
   */
  async function addSnippets(
    client: ImapFlow,
    found: Map<number, { row: MailRow; text?: TextPart }>
  ): Promise<void> {
    const byPart = new Map<string, number[]>();
    for (const [uid, { text }] of found) {
      if (text) byPart.set(text.part, [...(byPart.get(text.part) ?? []), uid]);
    }
    for (const [key, uids] of byPart) {
      for await (const message of client.fetch(
        uids.join(","),
        { bodyParts: [{ key, start: 0, maxLength: 4096 }] },
        { uid: true }
      )) {
        const entry = found.get(message.uid);
        const bytes: Buffer | undefined = message.bodyParts?.values().next().value;
        if (!entry?.text || !bytes) continue;
        const raw = decodePartPreview(bytes, entry.text.encoding, entry.text.parameters?.charset);
        // A cut-off HTML preview can end inside a style block or a tag.
        const text = /html/i.test(entry.text.type)
          ? htmlToText(
              raw
                .replace(/<(style|script|head|title)\b(?![\s\S]*<\/\1)[\s\S]*$/i, "")
                .replace(/<[^>]*$/, "")
            )
          : raw;
        const snippet = snippetOf(tidyText(text));
        if (snippet) entry.row.snippet = snippet;
      }
    }
  }

  async function searchGmail(account: string, query: MailQuery, limit: number, page?: string) {
    const result = await needGmail().gmail.searchMessages(account, {
      query: gmailQuery(query),
      pageSize: limit,
      pageToken: page,
    });
    const names = await labelNames(account);
    return {
      messages: result.messages.map((view: any) =>
        view.error
          ? ({ id: gmailId("message", account, view.id), account, error: view.error } as MailRow)
          : gmailRow(account, view, names)
      ),
      next: result.nextPageToken ?? undefined,
    };
  }

  function checkIcloudId(id: string) {
    needIcloud().checkId(id);
  }

  function formatIcloudMessage(
    ctx: ConnectorContext,
    id: string,
    message: MessageResource,
    format: string,
    maxBodyChars: number
  ) {
    const text = tidyText(message.textBody || htmlToText(message.htmlBody ?? ""));
    const replyTo = message.replyTo.filter(
      (address) => !message.from.some((item) => sameAddress(item, address))
    );
    return {
      id,
      account: ctx.account,
      folder: message.mailbox,
      date: message.date,
      from: message.from[0] ? displayAddress(message.from[0]) : "",
      ...(replyTo.length && { replyTo: displayAddresses(replyTo) }),
      to: displayAddresses(message.to),
      ...(message.cc.length && { cc: displayAddresses(message.cc) }),
      ...(message.bcc.length && { bcc: displayAddresses(message.bcc) }),
      subject: message.subject,
      unread: !message.flags?.isRead,
      flagged: message.flags?.isFlagged ?? false,
      ...bounded(text, maxBodyChars),
      ...(format === "html" && message.htmlBody && { htmlBody: message.htmlBody }),
      attachments: message.attachments.map((item) => ({
        id: item.id,
        name: item.name,
        mimeType: item.mimeType,
        size: item.size,
      })),
    };
  }

  async function icloudMessage(id: string, format: string, maxBodyChars: number) {
    return runIcloud(async (ctx) => {
      checkIcloudId(id);
      const read = await imapReadMessage(id, false, ctx.imapDeps);
      if (!read.message) throw new Error(read.error ?? "The message could not be read.");
      const message = read.message;
      if (/draft/i.test(message.mailbox ?? "")) {
        // A draft another mail app saved: its revision lets mail_send send it.
        return icloudDraftResult(await ctx.drafts.getImapDraft(id));
      }
      return formatIcloudMessage(ctx, id, message, format, maxBodyChars);
    });
  }

  /** The conversation an iCloud message is in, oldest first, from every folder. */
  async function icloudConversation(id: string, format: string, maxBodyChars: number) {
    return runIcloud(async (ctx) => {
      checkIcloudId(id);
      const { found, fetched } = await ctx.withImap(async (client) => {
        const boxes = await icloudMailboxesOnClient(ctx, client);
        const found = await findConversation(
          client,
          decodeImapId(id)!,
          (address) => ctx.settings.addresses.some((own) => sameAddress(own, address)),
          boxes
        );
        // Batch-fetch all non-draft conversation messages grouped by folder (1 lock + 1 FETCH per folder).
        const nonDrafts = found.messages.filter((item) => !/draft/i.test(item.path));
        const fetched = nonDrafts.length
          ? await imapReadMessagesOnClient(client as any, ctx.account, nonDrafts, false)
          : new Map<string, MessageResource>();
        return { found, fetched };
      });
      const messages = [];
      for (const item of found.messages) {
        const itemId = encodeImapId(ctx.account, item.path, item.uid);
        if (/draft/i.test(item.path)) {
          messages.push(icloudDraftResult(await ctx.drafts.getImapDraft(itemId)));
          continue;
        }
        const message = fetched.get(itemId);
        if (!message) throw new Error(`IMAP message UID ${item.uid} not found in "${item.path}".`);
        messages.push(formatIcloudMessage(ctx, itemId, message, format, maxBodyChars));
      }
      return {
        account: ctx.account,
        messages,
        ...(found.omitted && { omitted: found.omitted }),
      };
    });
  }

  /** A forward of an iCloud message, with its attachments, below the comments. */
  async function icloudForward(sourceId: string, comment: { body?: string; htmlBody?: string }) {
    const ctx = needIcloud();
    checkIcloudId(sourceId);
    const read = await imapReadMessage(sourceId, false, ctx.imapDeps);
    if (!read.message) throw new Error(read.error ?? "The message could not be read.");
    const original = read.message;
    const fields = (
      [
        ["From", original.from.join(", ")],
        ["Date", original.date],
        ["Subject", original.subject],
        ["To", original.to.join(", ")],
        ["Cc", original.cc.join(", ")],
      ] as Array<[string, string | undefined]>
    ).filter((field): field is [string, string] => Boolean(field[1]));
    const intro = FORWARD_INTRO;
    const originalText = original.textBody || htmlToText(original.htmlBody ?? "");
    const body =
      `${comment.body ?? (comment.htmlBody ? htmlToText(comment.htmlBody) : "")}\n\n${intro}\n${fields
        .map(([name, value]) => `${name}: ${value}`)
        .join("\n")}\n\n${originalText}`.trimStart();
    const htmlBody =
      comment.htmlBody || original.htmlBody
        ? `${comment.htmlBody ?? textAsHtml(comment.body ?? "")}<br><br><div>${intro}<br>${fields
            .map(([name, value]) => `${name}: ${escapeHtml(value)}`)
            .join("<br>")}</div><br>${
            original.htmlBody ? bodyHtml(original.htmlBody) : textAsHtml(originalText)
          }`
        : undefined;
    const files: InlineAttachment[] = [];
    for (const item of original.attachments) {
      const part = item.id.slice(item.id.lastIndexOf("#") + 1);
      const fetched = await imapFetchAttachment(sourceId, part, ctx.imapDeps);
      if (!fetched.success || fetched.base64 === undefined) {
        throw new Error(fetched.error ?? `Could not fetch "${item.name}" to forward.`);
      }
      files.push({ filename: item.name, contentBase64: fetched.base64 });
    }
    return { subject: withSubjectPrefix(original.subject, "Fwd:"), body, htmlBody, files };
  }

  function opResult(result: ImapOpResult): ImapOpResult {
    if (!result.success) throw new Error(result.error ?? "The IMAP operation failed.");
    return result;
  }

  // ---------------------------------------------------------------- Attachments

  const inlineAttachment = () =>
    z.object({ filename: z.string().min(1).max(255), contentBase64: z.string().min(1) });
  const attachments = () =>
    z
      .array(
        uploads ? z.union([inlineAttachment(), z.object(uploadRefShape())]) : inlineAttachment()
      )
      .max(20)
      .optional()
      .describe(
        uploads
          ? "Inline {filename, contentBase64}, or {uploadId} from create_attachment_upload for a local file; 25 MB in all."
          : "Inline {filename, contentBase64}; 25 MB in all."
      );
  type AttachmentArg = InlineAttachment | UploadRef;

  /** Attachments for an iCloud draft, uploads read from storage. */
  function icloudFiles<R>(
    items: AttachmentArg[] | undefined,
    run: (files: Array<InlineAttachment | MimeDraftAttachment> | undefined) => Promise<R>
  ): Promise<R> {
    return withUploads(
      uploads,
      items,
      (file: UploadedFile, ref: UploadRef): MimeDraftAttachment => ({
        filename: ref.filename ?? file.filename,
        content: file.content,
        contentType: file.contentType,
      }),
      run
    );
  }

  /** Attachments for a Gmail draft. */
  function gmailFiles<R>(
    items: AttachmentArg[] | undefined,
    run: (files: AttachmentInput[] | undefined) => Promise<R>
  ): Promise<R> {
    return withUploads(
      uploads,
      items,
      (file: UploadedFile, ref: UploadRef): AttachmentInput => {
        const filename = ref.filename ?? file.filename;
        return {
          content: file.content,
          filename,
          mimeType: file.contentType ?? detectMimeType(filename),
        };
      },
      (files) =>
        run(
          files?.map((item) =>
            "contentBase64" in item
              ? {
                  content: item.contentBase64,
                  filename: item.filename,
                  mimeType: detectMimeType(item.filename),
                }
              : item
          )
        )
    );
  }

  // ---------------------------------------------------------------- Shared fields

  const accountsField = () =>
    z
      .array(z.string().min(1).max(254))
      .max(20)
      .optional()
      .describe(
        'Accounts to cover: "iCloud" or an iCloud address, or a Gmail address or nickname (see list_accounts). Default: every account.'
      );
  const emails = (description: string) =>
    z.array(z.string().email()).max(100).optional().describe(description);
  const includeSignature = () =>
    z
      .boolean()
      .optional()
      .describe("Add the sender's saved signature to supplied body content; default true.");

  // ---------------------------------------------------------------- Reading

  tool(
    "mail_search",
    "Search mail in every account, or those in accounts, newest first. Returns headers, not bodies: read one with mail_read. text finds only the messages that contain it, so later replies in a conversation can be missing: before saying where a conversation stands, read it with mail_read thread: true. Each account returns up to limit messages; pass nextCursor back as cursor for more.",
    {
      accounts: accountsField(),
      folder: z
        .string()
        .min(1)
        .optional()
        .describe(
          "inbox (default), sent, drafts, archive, junk, trash, all (everything but drafts, junk and trash), or a folder or Gmail label name from mail_list_folders."
        ),
      text: z
        .string()
        .optional()
        .describe("Words anywhere in the message. Gmail operators also work for Gmail accounts."),
      from: z.string().optional().describe("Part of the sender's name or address."),
      to: z
        .string()
        .optional()
        .describe(
          "Part of a recipient's name or address; the iCloud inbox also receives mail for custom-domain addresses."
        ),
      with: z
        .string()
        .optional()
        .describe(
          "Part of the name or address of someone the mail is from, to or copied to: your mail with them both ways. Without folder, searches all."
        ),
      subject: z.string().optional().describe("Part of the subject."),
      since: z.string().date().optional().describe("YYYY-MM-DD, inclusive."),
      before: z.string().date().optional().describe("YYYY-MM-DD, exclusive."),
      unread: z.boolean().optional().describe("true for unread mail only, false for read only."),
      flagged: z.boolean().optional().describe("Flagged (Gmail: starred) mail only, or unflagged."),
      hasAttachment: z.boolean().optional(),
      limit: z.number().int().min(1).max(50).default(20).describe("Messages per account."),
      cursor: z
        .string()
        .optional()
        .describe("nextCursor from a previous call with the same filters."),
    },
    "read",
    async (args) => {
      const positions = args.cursor ? decodeCursor(args.cursor) : undefined;
      const targets = await mailAccounts(positions ? Object.keys(positions) : args.accounts);
      // A correspondence is in Sent as much as in the inbox.
      const query: MailQuery = { ...args, folder: args.folder ?? (args.with ? "all" : undefined) };
      const results = await Promise.all(
        targets.map(async (account) => {
          try {
            const at = positions?.[account.name];
            const found =
              account.kind === "icloud"
                ? await searchIcloud(query, args.limit, Number(at ?? 0))
                : await searchGmail(account.name, query, args.limit, at as string | undefined);
            return { account: account.name, ...found };
          } catch (error) {
            return { account: account.name, error: (error as Error).message };
          }
        })
      );
      const messages = results
        .flatMap((result) => ("messages" in result ? result.messages : []))
        .sort((a, b) => (b.date ?? "").localeCompare(a.date ?? ""));
      const next = Object.fromEntries(
        results.flatMap((result) =>
          "next" in result && result.next !== undefined ? [[result.account, result.next]] : []
        )
      );
      const errors = results.flatMap((result) =>
        "error" in result ? [{ account: result.account, error: result.error }] : []
      );
      return {
        messages,
        ...(errors.length && { errors }),
        ...(Object.keys(next).length && { nextCursor: encodeCursor(next) }),
      };
    }
  );

  tool(
    "mail_read",
    "Read a message, a whole conversation (thread: true, or a Gmail thread ID), or a draft (with its revision), with attachment IDs for mail_get_attachment. A conversation comes oldest first from every folder, your sent replies included, so its last message is where it stands. Does not mark mail read.",
    {
      id: readableId(),
      thread: z
        .boolean()
        .default(false)
        .describe("true: the whole conversation the message is in, not just the message."),
      format: z
        .enum(["text", "html"])
        .default("text")
        .describe("text: the plain-text body. html: also the HTML body."),
      maxBodyChars: z
        .number()
        .int()
        .min(100)
        .max(200000)
        .default(DEFAULT_BODY_CHARS)
        .describe("Truncate each body to this many characters."),
    },
    "read",
    async (args) => {
      const parsed = parseGmailId(args.id);
      if (!parsed) {
        if (args.id.startsWith("apple-draft:")) {
          return runIcloud(async (ctx) => icloudDraftResult(await ctx.drafts.getDraft(args.id)));
        }
        return args.thread
          ? icloudConversation(args.id, args.format, args.maxBodyChars)
          : icloudMessage(args.id, args.format, args.maxBodyChars);
      }
      const { gmail } = needGmail();
      const account = (await accountOf(args.id)).name;
      const format = args.format === "html" ? "FULL_CONTENT" : "PLAIN_TEXT";
      if (parsed.kind === "draft") {
        return gmailDraft(
          account,
          await gmail.getDraft(account, parsed.id, format, args.maxBodyChars)
        );
      }
      const names = await labelNames(account);
      let threadId = parsed.kind === "thread" ? parsed.id : undefined;
      if (args.thread && parsed.kind === "message") {
        const view: Record<string, unknown> = await gmail.getMessage(
          account,
          parsed.id,
          "METADATA_ONLY"
        );
        threadId = view.threadId as string | undefined;
      }
      if (threadId) {
        const thread = await gmail.getThread(account, threadId, format, args.maxBodyChars);
        return {
          threadId: gmailId("thread", account, threadId),
          account,
          messages: thread.messages.map((view) => gmailMessage(account, view, names)),
        };
      }
      return gmailMessage(
        account,
        await gmail.getMessage(account, parsed.id, format, args.maxBodyChars),
        names
      );
    }
  );

  tool(
    "mail_get_attachment",
    uploads
      ? "Download one attachment, by an ID from mail_read, as base64 (up to 20 MiB), or with link: true as a URL to fetch it from within 15 minutes, which keeps its bytes out of the conversation."
      : "Download one attachment, by an ID from mail_read, as base64 (up to 20 MiB).",
    {
      id: attachmentId(),
      ...(uploads && {
        link: z
          .boolean()
          .default(false)
          .describe(
            "true: return a download URL instead of base64, for clients that can run shell commands (curl -o <file> '<url>')."
          ),
      }),
    },
    "read",
    async (args) => {
      // Only offered when uploads are set up.
      const asLink = async (file: {
        size?: number;
        filename: string;
        mimeType?: string;
        contentBase64: string;
      }) => ({
        id: args.id,
        size: file.size,
        filename: file.filename,
        ...(file.mimeType && { mimeType: file.mimeType }),
        ...(await uploads!.share({
          filename: file.filename,
          content: Buffer.from(file.contentBase64, "base64"),
          contentType: file.mimeType,
        })),
      });
      const parsed = parseGmailId(args.id);
      if (parsed) {
        const account = (await accountOf(args.id)).name;
        const split = parsed.id.indexOf(":");
        const [message, attachment] = [parsed.id.slice(0, split), parsed.id.slice(split + 1)];
        const { gmail } = needGmail();
        const result = await gmail.getAttachment(account, message, attachment);
        if ((args as { link?: boolean }).link) {
          // Gmail's attachment ID carries no file name, so the message's parts give it.
          const info = await gmail
            .attachmentInfo(account, message, attachment, result.size)
            .catch((error) => {
              console.warn("Could not name a Gmail attachment:", (error as Error).message);
              return {} as { filename?: string; mimeType?: string };
            });
          return asLink({ ...result, filename: info.filename ?? "attachment", ...info });
        }
        return { id: args.id, size: result.size, contentBase64: result.contentBase64 };
      }
      const at = args.id.lastIndexOf("#");
      const message = args.id.slice(0, at);
      const result = await runIcloud(async (ctx) => {
        checkIcloudId(message);
        return imapFetchAttachment(message, args.id.slice(at + 1), ctx.imapDeps);
      });
      if (!result.success) throw new Error(result.error ?? "Attachment not found.");
      if ((result.bytes ?? 0) > MAX_ATTACHMENT_BYTES) throw new Error("Attachment exceeds 20 MiB.");
      if ((args as { link?: boolean }).link) {
        return asLink({
          size: result.bytes,
          filename: result.filename || "attachment",
          mimeType: result.mimeType,
          contentBase64: result.base64 ?? "",
        });
      }
      return {
        id: args.id,
        size: result.bytes,
        mimeType: result.mimeType,
        contentBase64: result.base64,
      };
    }
  );

  tool(
    "mail_list_folders",
    "List the folders (iCloud mailboxes and Gmail labels) of every account, or those in accounts, with the special folder each one is and how many messages it holds (total) and how many are unread.",
    { accounts: accountsField() },
    "read",
    async (args) => {
      const targets = await mailAccounts(args.accounts);
      const perAccount = await Promise.all(
        targets.map(async (account) => {
          const ownFolders: unknown[] = [];
          try {
            if (account.kind === "icloud") {
              const boxes = await runIcloud((ctx) =>
                ctx.withImap(async (client) => {
                  const listed = (await client.list({
                    statusQuery: { messages: true, unseen: true },
                  })) as Mailbox[];
                  icloudMailboxCaches.set(ctx, { at: Date.now(), boxes: listed });
                  return listed;
                })
              );
              for (const box of boxes) {
                const special = mailboxSpecial(box);
                ownFolders.push({
                  account: account.name,
                  name: box.path,
                  ...(special && { special }),
                  ...(box.status && { total: box.status.messages, unread: box.status.unseen }),
                });
              }
            } else {
              const { gmail } = needGmail();
              const labels = (await gmail.listLabels(account.name)).labels.filter(
                (label: { id: string }) =>
                  !/^(CATEGORY_|CHAT$|UNREAD$|STARRED$|IMPORTANT$)/.test(label.id)
              );
              const counts = await gmail
                .labelCounts(
                  account.name,
                  labels.map((label: { id: string }) => label.id)
                )
                .catch(() => new Map<string, { total: number; unread: number }>());
              for (const label of labels) {
                const special = specialFolder(label.id === "SPAM" ? "junk" : label.id);
                ownFolders.push({
                  account: account.name,
                  name: label.name,
                  ...(label.type === "system" && special && { special }),
                  ...counts.get(label.id),
                });
              }
            }
            return { folders: ownFolders };
          } catch (error) {
            return {
              folders: [] as unknown[],
              error: { account: account.name, error: (error as Error).message },
            };
          }
        })
      );
      const folders = perAccount.flatMap((entry) => entry.folders);
      const errors = perAccount.flatMap((entry) => (entry.error ? [entry.error] : []));
      return { folders, ...(errors.length && { errors }) };
    }
  );

  // ---------------------------------------------------------------- Drafts and sending

  const composeFields = () => ({
    to: emails("Recipients, as plain addresses."),
    cc: emails("Cc recipients."),
    bcc: emails("Bcc recipients."),
    subject: z.string().optional(),
    body: z
      .string()
      .optional()
      .describe("Plain-text body; no Markdown. Put formatting in htmlBody."),
    htmlBody: z
      .string()
      .optional()
      .describe("HTML body; body, if given, is its plain-text alternative."),
  });

  /** One draft's fields, alone or as an item of messages. */
  const draftFields = () => ({
    from: z
      .string()
      .email()
      .optional()
      .describe(
        "Sending address; it picks the account. Default: the primary address, or for a reply or forward the account the original is in."
      ),
    ...composeFields(),
    attachments: attachments(),
    replyTo: messageId().optional().describe("Message (or Gmail thread) to reply to."),
    replyAll: z.boolean().optional().describe("Reply to every recipient of the original."),
    quoteOriginal: z
      .boolean()
      .optional()
      .describe("Quote the original below a reply; default true."),
    forward: messageId().optional().describe("Message to forward."),
    includeSignature: includeSignature(),
  });

  tool(
    "mail_create_draft",
    `Save a draft without sending it: a new message, a reply to replyTo (recipients, subject and threading come from the original), or a forward of forward with its attachments. Returns the saved draft with its revision for mail_send. For several different messages give messages, up to ${MAX_BATCH}, instead of one message's fields: it returns each draft's ID, revision, recipients and subject (not the bodies you wrote) and the signatures it added, and a draft that fails does not stop the others.`,
    {
      ...draftFields(),
      messages: z
        // Strict hosts send null for unset fields here too.
        .array(z.object(nullAsAbsent(draftFields())))
        .min(1)
        .max(MAX_BATCH)
        .optional()
        .describe("Several drafts, each with the fields of one, saved in this order."),
    },
    "write",
    async (args) => {
      if (!args.messages) return createDraft(args);
      const { messages, ...single } = args;
      if (Object.values(single).some((value) => value !== undefined)) {
        throw new Error("Give messages, or one message's fields, not both.");
      }
      const drafts: unknown[] = [];
      const signatures: Record<string, string> = {};
      for (const [index, message] of (messages as any[]).entries()) {
        try {
          // The bodies are what the caller wrote; leaving them out keeps the result short.
          const draft = await createDraft(message);
          const appliedSignature: string | undefined = draft.signature;
          delete draft.body;
          delete draft.htmlBody;
          delete draft.signature;
          drafts.push(draft);
          const from = addressesIn(draft.from)[0];
          if (from && appliedSignature) signatures[from] = appliedSignature;
        } catch (error) {
          drafts.push({ index, error: (error as Error).message });
        }
      }
      const failed = drafts.filter((draft: any) => draft.error).length;
      return {
        drafts,
        created: drafts.length - failed,
        ...(failed && { failed }),
        ...(Object.keys(signatures).length && { signatures }),
      };
    }
  );

  async function createDraft(args: any): Promise<any> {
    if (args.replyTo && args.forward) throw new Error("Give replyTo or forward, not both.");
    const source: string | undefined = args.replyTo ?? args.forward;
    const account = source ? await accountOf(source) : await senderAccount(args.from);
    if (source && args.from && !(await sendsAs(account, args.from))) {
      throw new Error(`${args.from} cannot send from ${account.name}, where the original is.`);
    }
    if (!source && !args.to?.length && !args.cc?.length && !args.bcc?.length) {
      throw new Error("Give at least one recipient.");
    }
    return account.kind === "icloud"
      ? createIcloudDraft(args)
      : createGmailDraft(account.name, args);
  }

  async function buildIcloudComposeInput(args: any, files: any[] | undefined) {
    const ctx = needIcloud();
    const from = icloudSender(args.from);
    let signature: string | undefined;
    const sign = <T extends { body?: string; htmlBody?: string | null }>(mail: T) => {
      const result = applySigned(mail, from, args.includeSignature);
      signature ??= result.signature;
      return result.mail;
    };
    if (args.replyTo) {
      checkIcloudId(args.replyTo);
      const preview = await ctx.drafts.previewReply(
        sign({
          originalMessageId: args.replyTo,
          from,
          body: args.body ?? (args.htmlBody ? htmlToText(args.htmlBody) : ""),
          replyAll: args.replyAll ?? false,
          quoteOriginal: args.quoteOriginal ?? true,
        }) as any
      );
      if (!preview.success || !preview.reply) {
        throw new Error(preview.error ?? "Could not prepare reply.");
      }
      return {
        input: {
          ...preview.reply,
          from,
          ...(args.to?.length && { to: args.to }),
          ...(args.cc?.length && { cc: args.cc }),
          ...(args.bcc?.length && { bcc: args.bcc }),
          ...(args.subject && { subject: args.subject }),
          ...(args.htmlBody && {
            htmlBody: sign({ htmlBody: args.htmlBody }).htmlBody ?? undefined,
          }),
          ...(files?.length && { attachments: files }),
        },
        signature,
      };
    }
    // The signature belongs to the new text, above a forwarded message.
    const content = sign({ body: args.body ?? "", htmlBody: args.htmlBody });
    const forward = args.forward
      ? await icloudForward(args.forward, {
          body: content.body,
          htmlBody: content.htmlBody ?? undefined,
        })
      : undefined;
    return {
      input: {
        from,
        to: args.to ?? [],
        cc: args.cc,
        bcc: args.bcc,
        subject: args.subject || forward?.subject || "",
        body: forward?.body ?? content.body ?? "",
        htmlBody: (forward ? forward.htmlBody : content.htmlBody) ?? undefined,
        attachments: [...(forward?.files ?? []), ...(files ?? [])],
      },
      signature,
    };
  }

  async function createIcloudDraft(args: any) {
    return runIcloud((ctx) =>
      icloudFiles(args.attachments, async (files) => {
        const { input, signature } = await buildIcloudComposeInput(args, files);
        return {
          ...icloudDraftResult(await ctx.drafts.createDraft(input)),
          ...(signature && { signature }),
        };
      })
    );
  }

  /** The Gmail message a reply goes to: the message, or a thread's latest one. */
  async function gmailReplyTarget(account: string, id: string): Promise<string> {
    const parsed = parseGmailId(id)!;
    if (parsed.kind === "message") return parsed.id;
    const thread = await needGmail().gmail.getThread(account, parsed.id, "MINIMAL");
    const latest = thread.messages.at(-1)?.id as string | undefined;
    if (!latest) throw new Error("That thread has no message to reply to.");
    return latest;
  }

  async function gmailDefaultAddress(account: string): Promise<string> {
    const list = await needGmail().gmail.sendAs(account);
    return (list.find((item) => item.isDefault) ?? list[0])?.sendAsEmail ?? account;
  }

  async function createGmailDraft(account: string, args: any) {
    await refreshSettings();
    const { gmail } = needGmail();
    const signer = args.from ?? (await gmailDefaultAddress(account));
    const { mail: content, signature } = applySigned(
      { body: args.body, htmlBody: args.htmlBody },
      signer,
      args.includeSignature
    );
    const replyTo = args.replyTo ? await gmailReplyTarget(account, args.replyTo) : undefined;
    const forwardOf = args.forward ? parseGmailId(args.forward)!.id : undefined;
    return gmailFiles(args.attachments, async (files) => {
      const draft = await gmail.createDraft(account, {
        from: args.from,
        to: args.to,
        cc: args.cc,
        bcc: args.bcc,
        subject: args.subject,
        body: content.body,
        htmlBody: content.htmlBody ?? undefined,
        attachments: files,
        replyToMessageId: replyTo,
        replyAll: args.replyAll,
        quote: args.quoteOriginal ?? true,
        forwardOf,
      });
      return { ...(await gmailDraftById(account, draft.id)), ...(signature && { signature }) };
    });
  }

  /** A Gmail draft's ID, once its revision matches. */
  async function checkedGmailDraft(id: string, revision: string) {
    const account = (await accountOf(id)).name;
    const draft = parseGmailId(id)!.id;
    const current = await needGmail().gmail.draftRevision(account, draft);
    if (current !== revision) {
      throw new Error(
        `The draft changed since revision ${revision}; its current revision is ${current}. Read it again with mail_read.`
      );
    }
    return { account, draft };
  }

  tool(
    "mail_update_draft",
    "Change a draft saved by mail_create_draft: given fields replace its own, the rest stay. A new body replaces the text above a reply's quoted original or a forwarded message, which stay. Needs the draft's current revision, and returns the new one.",
    {
      draftId: draftId(),
      revision: z.string().min(1).describe("The draft's current revision."),
      from: z.string().email().optional().describe("Another sending address of the same account."),
      ...composeFields(),
      attachmentsToAdd: attachments(),
      attachmentNamesToRemove: z.array(z.string()).max(20).optional(),
      includeSignature: includeSignature(),
      quoteOriginal: z
        .boolean()
        .optional()
        .describe(
          "Keep the quoted original or forwarded message below a new body; default true. false drops it."
        ),
    },
    "write",
    async (args) => {
      const account = await accountOf(args.draftId);
      if (args.from && !(await sendsAs(account, args.from))) {
        throw new Error(`${args.from} cannot send from ${account.name}.`);
      }
      const hasBody = args.body !== undefined || Boolean(args.htmlBody);
      if (account.kind === "gmail") {
        await refreshSettings();
        const { gmail } = needGmail();
        const { draft } = await checkedGmailDraft(args.draftId, args.revision);
        const signer =
          args.from ??
          addressesIn(
            String(
              ((await gmail.getDraft(account.name, draft, "METADATA_ONLY")) as { sender?: string })
                .sender ?? ""
            )
          )[0] ??
          account.name;
        const { mail: content, signature } = hasBody
          ? applySigned({ body: args.body, htmlBody: args.htmlBody }, signer, args.includeSignature)
          : { mail: {} as { body?: string; htmlBody?: string | null }, signature: undefined };
        return gmailFiles(args.attachmentsToAdd, async (files) => {
          await gmail.updateDraft(account.name, draft, {
            from: args.from,
            to: args.to,
            cc: args.cc,
            bcc: args.bcc,
            subject: args.subject,
            ...content,
            htmlBody: content.htmlBody ?? undefined,
            attachmentsToAdd: files,
            attachmentNamesToRemove: args.attachmentNamesToRemove,
            keepQuoted: args.quoteOriginal,
          });
          return {
            ...(await gmailDraftById(account.name, draft)),
            ...(signature && { signature }),
          };
        });
      }
      if (!args.draftId.startsWith("apple-draft:")) {
        throw new Error(
          "This draft was saved by another mail app: send or delete it here, or edit it there."
        );
      }
      return runIcloud((ctx) => {
        const from = args.from ? icloudSender(args.from) : undefined;
        let appliedSignature: string | undefined;
        const resolveContent = hasBody
          ? (current: Draft) => {
              const signer = from ?? addressesIn(current.from)[0] ?? current.from;
              const next = applySigned(
                { body: args.body, htmlBody: args.htmlBody },
                signer,
                args.includeSignature
              );
              appliedSignature = next.signature;
              // Body and HTML stay in step, and the quoted original stays below.
              return editedContent(
                current,
                { body: next.mail.body, htmlBody: next.mail.htmlBody || undefined },
                args.quoteOriginal
              );
            }
          : undefined;
        return icloudFiles(args.attachmentsToAdd, async (files) => ({
          ...icloudDraftResult(
            await ctx.drafts.updateDraft(args.draftId, {
              expectedRevision: args.revision,
              from,
              to: args.to,
              cc: args.cc,
              bcc: args.bcc,
              subject: args.subject,
              resolveContent,
              attachmentsToAdd: files,
              attachmentNamesToRemove: args.attachmentNamesToRemove,
            })
          ),
          ...(appliedSignature && { signature: appliedSignature }),
        }));
      });
    }
  );

  tool(
    "mail_list_drafts",
    "List drafts in every account, or those in accounts, newest first with a snippet: Gmail drafts and the iCloud drafts saved here. iCloud drafts saved by other mail apps are in mail_search with folder drafts.",
    {
      accounts: accountsField(),
      text: z
        .string()
        .optional()
        .describe("Only drafts with these words in the subject, recipients or body."),
      limit: z.number().int().min(1).max(50).default(20).describe("Drafts per account."),
    },
    "read",
    async (args) => {
      const words: string[] = args.text?.toLowerCase().split(/\s+/).filter(Boolean) ?? [];
      const targets = await mailAccounts(args.accounts);
      const perAccount = await Promise.all(
        targets.map(async (account) => {
          try {
            if (account.kind === "icloud") {
              const list = await runIcloud((ctx) => ctx.drafts.listDrafts());
              if (!list.success) throw new Error(list.error ?? "Could not list drafts.");
              const found = (list.drafts ?? [])
                .filter((draft) => {
                  const haystack = [
                    draft.subject,
                    ...draft.to,
                    ...draft.cc,
                    ...draft.bcc,
                    draft.body,
                  ]
                    .join("\n")
                    .toLowerCase();
                  return words.every((word) => haystack.includes(word));
                })
                .sort((a, b) => (b.updatedAt ?? "").localeCompare(a.updatedAt ?? ""))
                .slice(0, args.limit);
              return { drafts: found.map((draft) => icloudDraft(draft, false)) as unknown[] };
            }
            const list = await needGmail().gmail.listDrafts(account.name, {
              pageSize: args.limit,
              ...(args.text && { query: args.text }),
            });
            return {
              drafts: list.drafts.map((view: any) =>
                view.error
                  ? { draftId: gmailId("draft", account.name, view.id), error: view.error }
                  : gmailDraft(account.name, view)
              ) as unknown[],
            };
          } catch (error) {
            return {
              drafts: [] as unknown[],
              error: { account: account.name, error: (error as Error).message },
            };
          }
        })
      );
      const drafts = perAccount.flatMap((entry) => entry.drafts);
      const errors = perAccount.flatMap((entry) => (entry.error ? [entry.error] : []));
      return { drafts, ...(errors.length && { errors }) };
    }
  );

  tool(
    "mail_delete_draft",
    "Delete a draft. An iCloud draft another mail app saved goes to Trash.",
    { draftId: draftId() },
    "destructive",
    async (args) => {
      const account = await accountOf(args.draftId);
      if (account.kind === "gmail") {
        await needGmail().gmail.deleteDraft(account.name, parseGmailId(args.draftId)!.id);
        return { deleted: args.draftId };
      }
      if (args.draftId.startsWith("apple-draft:")) {
        return runIcloud(async (ctx) => {
          const result = await ctx.drafts.deleteDraft(args.draftId);
          if (!result.success) throw new Error(result.error ?? "The draft could not be deleted.");
          return { deleted: args.draftId };
        });
      }
      return runIcloud(async (ctx) => {
        checkIcloudId(args.draftId);
        opResult(await imapDeleteMessageById(args.draftId, ctx.imapDeps));
        return { deleted: args.draftId };
      });
    }
  );

  tool(
    "mail_send",
    `Send a draft as saved (or with inline edits) from its own account, and keep a copy in Sent. Needs the draft's current revision. Returns the sent message's ID, its Message-ID header and when it went. For several drafts give drafts, up to ${MAX_BATCH}, sent in order over one login: each gets its own result, a draft that is refused does not stop the rest, and 10 s after the last send the inbox is checked for bounces (bouncesCheckedAt; later ones arrive as mail from mailer-daemon). Never resend after an uncertain outcome: check Sent first.`,
    {
      draftId: draftId().optional(),
      revision: z.string().min(1).optional().describe("The draft's current revision."),
      from: z.string().email().optional().describe("Another sending address of the same account."),
      ...composeFields(),
      attachmentsToAdd: attachments(),
      attachmentNamesToRemove: z.array(z.string()).max(20).optional(),
      includeSignature: includeSignature(),
      quoteOriginal: z
        .boolean()
        .optional()
        .describe(
          "Keep the quoted original or forwarded message below a new body; default true. false drops it."
        ),
      drafts: z
        .array(
          z.object({
            draftId: draftId(),
            revision: z.string().min(1).describe("The draft's current revision."),
          })
        )
        .min(1)
        .max(MAX_BATCH)
        .optional()
        .describe("Several drafts to send, in this order, instead of draftId and revision."),
    },
    "write",
    async (args) => {
      const hasEdits =
        args.from !== undefined ||
        args.to !== undefined ||
        args.cc !== undefined ||
        args.bcc !== undefined ||
        args.subject !== undefined ||
        args.body !== undefined ||
        args.htmlBody !== undefined ||
        Boolean(args.attachmentsToAdd?.length) ||
        Boolean(args.attachmentNamesToRemove?.length);
      if (args.drafts) {
        if (args.draftId || args.revision || hasEdits) {
          throw new Error("Give drafts, or one draftId and revision, not both.");
        }
        return sendBatch(args.drafts);
      }
      if (!args.draftId || !args.revision) throw new Error("Give draftId and revision, or drafts.");
      if (hasEdits) return updateAndSendOne(args);
      return sendOne(args.draftId, args.revision);
    }
  );

  tool(
    "mail_send_direct",
    "Compose and send an email directly without saving a draft first: a new message, a reply (replyTo) or a forward (forward). Saved signatures are added (returned as signature when appended) and a copy is kept in Sent. Only call when the owner has already asked to send.",
    {
      ...draftFields(),
    },
    "write",
    async (args) => {
      if (args.replyTo && args.forward) throw new Error("Give replyTo or forward, not both.");
      const source: string | undefined = args.replyTo ?? args.forward;
      const account = source ? await accountOf(source) : await senderAccount(args.from);
      if (source && args.from && !(await sendsAs(account, args.from))) {
        throw new Error(`${args.from} cannot send from ${account.name}, where the original is.`);
      }
      if (!source && !args.to?.length && !args.cc?.length && !args.bcc?.length) {
        throw new Error("Give at least one recipient.");
      }
      if (account.kind === "gmail") {
        await refreshSettings();
        const { gmail } = needGmail();
        const signer = args.from ?? (await gmailDefaultAddress(account.name));
        const { mail: content, signature } = applySigned(
          { body: args.body, htmlBody: args.htmlBody },
          signer,
          args.includeSignature
        );
        const replyTo = args.replyTo
          ? await gmailReplyTarget(account.name, args.replyTo)
          : undefined;
        const forwardOf = args.forward ? parseGmailId(args.forward)!.id : undefined;
        const sent = await gmailFiles(args.attachments, (files) =>
          gmail.sendDirect(account.name, {
            from: args.from,
            to: args.to,
            cc: args.cc,
            bcc: args.bcc,
            subject: args.subject,
            body: content.body,
            htmlBody: content.htmlBody ?? undefined,
            attachments: files,
            replyToMessageId: replyTo,
            replyAll: args.replyAll,
            quote: args.quoteOriginal ?? true,
            forwardOf,
          })
        );
        const { headers, date } = await gmail
          .messageHeaders(account.name, sent.id, ["Message-ID", "To", "Cc", "Bcc", "Subject"])
          .catch(() => ({ headers: {} as Record<string, string>, date: undefined }));
        const list = (name: string) => displayAddresses(splitAddresses(headers[name] ?? null));
        return {
          sent: true as const,
          account: account.name,
          id: gmailId("message", account.name, sent.id),
          threadId: gmailId("thread", account.name, sent.threadId),
          viewUrl: sent.viewUrl,
          ...(headers["Message-ID"] && { messageId: headers["Message-ID"] }),
          ...(date && { sentAt: date }),
          ...(headers.To && { to: list("To") }),
          ...(headers.Cc && { cc: list("Cc") }),
          ...(headers.Bcc && { bcc: list("Bcc") }),
          ...(headers.Subject !== undefined && { subject: headers.Subject }),
          ...(signature && { signature }),
        };
      }
      return runIcloud(async (ctx) => {
        let signature: string | undefined;
        const result = await icloudFiles(args.attachments, async (files) => {
          const built = await buildIcloudComposeInput(args, files);
          signature = built.signature;
          return ctx.drafts.sendDirect(built.input);
        });
        if (!result.success) {
          throw new SendFailure(result.error ?? "The message was not sent.", result.uncertain);
        }
        const draft = result.draft;
        return {
          sent: true as const,
          account: ctx.account,
          ...(result.sentMessageId && { id: result.sentMessageId }),
          ...(result.messageId && { messageId: result.messageId }),
          ...(result.sentAt && { sentAt: result.sentAt }),
          ...(draft && { to: displayAddresses(draft.to) }),
          ...(draft?.cc.length && { cc: displayAddresses(draft.cc) }),
          ...(draft?.bcc.length && { bcc: displayAddresses(draft.bcc) }),
          ...(draft && { subject: draft.subject }),
          ...(signature && { signature }),
          ...(result.warning && { warning: result.warning }),
        };
      });
    }
  );

  async function updateAndSendOne(args: any): Promise<SentRow> {
    const account = await accountOf(args.draftId);
    if (args.from && !(await sendsAs(account, args.from))) {
      throw new Error(`${args.from} cannot send from ${account.name}.`);
    }
    const hasBody = args.body !== undefined || Boolean(args.htmlBody);
    if (account.kind === "gmail") {
      await refreshSettings();
      const { gmail } = needGmail();
      const { draft } = await checkedGmailDraft(args.draftId, args.revision);
      const signer =
        args.from ??
        addressesIn(
          String(
            ((await gmail.getDraft(account.name, draft, "METADATA_ONLY")) as { sender?: string })
              .sender ?? ""
          )
        )[0] ??
        account.name;
      const { mail: content, signature } = hasBody
        ? applySigned({ body: args.body, htmlBody: args.htmlBody }, signer, args.includeSignature)
        : { mail: {} as { body?: string; htmlBody?: string | null }, signature: undefined };
      await gmailFiles(args.attachmentsToAdd, (files) =>
        gmail.updateDraft(account.name, draft, {
          from: args.from,
          to: args.to,
          cc: args.cc,
          bcc: args.bcc,
          subject: args.subject,
          ...content,
          htmlBody: content.htmlBody ?? undefined,
          attachmentsToAdd: files,
          attachmentNamesToRemove: args.attachmentNamesToRemove,
          keepQuoted: args.quoteOriginal,
        })
      );
      const nextRevision = await gmail.draftRevision(account.name, draft);
      return { ...(await sendOne(args.draftId, nextRevision)), ...(signature && { signature }) };
    }
    if (!args.draftId.startsWith("apple-draft:")) {
      throw new Error(
        "This draft was saved by another mail app: send or delete it here, or edit it there."
      );
    }
    return runIcloud(async (ctx) => {
      const from = args.from ? icloudSender(args.from) : undefined;
      let appliedSignature: string | undefined;
      const resolveContent = hasBody
        ? (current: Draft) => {
            const signer = from ?? addressesIn(current.from)[0] ?? current.from;
            const next = applySigned(
              { body: args.body, htmlBody: args.htmlBody },
              signer,
              args.includeSignature
            );
            appliedSignature = next.signature;
            return editedContent(
              current,
              { body: next.mail.body, htmlBody: next.mail.htmlBody || undefined },
              args.quoteOriginal
            );
          }
        : undefined;
      const result = await icloudFiles(args.attachmentsToAdd, (files) =>
        ctx.drafts.updateAndSendDraft(args.draftId, {
          expectedRevision: args.revision,
          from,
          to: args.to,
          cc: args.cc,
          bcc: args.bcc,
          subject: args.subject,
          resolveContent,
          attachmentsToAdd: files,
          attachmentNamesToRemove: args.attachmentNamesToRemove,
        })
      );
      if (!result.success) {
        throw new SendFailure(result.error ?? "The draft was not sent.", result.uncertain);
      }
      const draft = result.draft;
      return {
        draftId: args.draftId,
        sent: true as const,
        account: ctx.account,
        ...(result.sentMessageId && { id: result.sentMessageId }),
        ...(result.messageId && { messageId: result.messageId }),
        ...(result.sentAt && { sentAt: result.sentAt }),
        ...(draft && { to: displayAddresses(draft.to) }),
        ...(draft?.cc.length && { cc: displayAddresses(draft.cc) }),
        ...(draft?.bcc.length && { bcc: displayAddresses(draft.bcc) }),
        ...(draft && { subject: draft.subject }),
        ...(appliedSignature && { signature: appliedSignature }),
        ...(result.warning && { warning: result.warning }),
      };
    });
  }

  /** A send that failed; `uncertain` when the message may still have gone. */
  class SendFailure extends Error {
    constructor(
      message: string,
      readonly uncertain = false
    ) {
      super(message);
    }
  }

  interface SentRow {
    draftId: string;
    sent: true;
    account: string;
    id?: string;
    threadId?: string;
    viewUrl?: string;
    messageId?: string;
    sentAt?: string;
    to?: string[];
    cc?: string[];
    bcc?: string[];
    subject?: string;
    signature?: string;
    warning?: string;
    bounced?: { id: string; reason: string };
  }

  async function sendOne(id: string, revision: string, smtp?: SmtpSession): Promise<SentRow> {
    const account = await accountOf(id);
    if (account.kind === "gmail") {
      const { gmail } = needGmail();
      const { draft } = await checkedGmailDraft(id, revision);
      let sent;
      try {
        sent = await gmail.sendMessage(account.name, { draftId: draft });
      } catch (error) {
        // Gmail answered with an error, or the request may have reached it.
        throw new SendFailure((error as Error).message, !(error instanceof GoogleApiError));
      }
      // What was sent, for the record; the message is out either way.
      const { headers, date } = await gmail
        .messageHeaders(account.name, sent.id, ["Message-ID", "To", "Cc", "Bcc", "Subject"])
        .catch(() => ({ headers: {} as Record<string, string>, date: undefined }));
      const list = (name: string) => displayAddresses(splitAddresses(headers[name] ?? null));
      return {
        draftId: id,
        sent: true,
        account: account.name,
        id: gmailId("message", account.name, sent.id),
        threadId: gmailId("thread", account.name, sent.threadId),
        viewUrl: sent.viewUrl,
        ...(headers["Message-ID"] && { messageId: headers["Message-ID"] }),
        ...(date && { sentAt: date }),
        ...(headers.To && { to: list("To") }),
        ...(headers.Cc && { cc: list("Cc") }),
        ...(headers.Bcc && { bcc: list("Bcc") }),
        ...(headers.Subject !== undefined && { subject: headers.Subject }),
      };
    }
    const sendIcloud = async (ctx: ConnectorContext): Promise<SentRow> => {
      const drafts = ctx.drafts;
      const result = id.startsWith("apple-draft:")
        ? await drafts.sendDraft(id, revision, smtp?.send)
        : await drafts.sendImapDraft(id, revision, smtp?.send);
      if (!result.success) {
        throw new SendFailure(result.error ?? "The draft was not sent.", result.uncertain);
      }
      const draft = result.draft;
      return {
        draftId: id,
        sent: true,
        account: ctx.account,
        ...(result.sentMessageId && { id: result.sentMessageId }),
        ...(result.messageId && { messageId: result.messageId }),
        ...(result.sentAt && { sentAt: result.sentAt }),
        ...(draft && { to: displayAddresses(draft.to) }),
        ...(draft?.cc.length && { cc: displayAddresses(draft.cc) }),
        ...(draft?.bcc.length && { bcc: displayAddresses(draft.bcc) }),
        ...(draft && { subject: draft.subject }),
        ...(result.warning && { warning: result.warning }),
      };
    };
    // When called from sendBatch, sendBatch already holds the iCloud serialization lock.
    return smtp ? sendIcloud(needIcloud()) : runIcloud(sendIcloud);
  }

  /** How long after a batch's last send starts the inbox is checked for bounces. */
  const bounceWaitMs = services.bounceWaitMs ?? BOUNCE_WAIT_MS;

  /** A delivery report: a bounce, or a delay notice. */
  interface Report {
    id: string;
    text: string;
  }

  /**
   * Mark each sent row whose bounce is already in its account's inbox: a
   * delivery report since the batch began that names the row's Message-ID
   * or, if it names none, one of its recipients. Returns what failed.
   */
  async function markBounces(rows: SentRow[], since: number): Promise<string | undefined> {
    const errors: string[] = [];
    for (const account of new Set(rows.map((row) => row.account))) {
      const own = rows.filter((row) => row.account === account);
      try {
        const reports =
          account === icloud?.account
            ? await icloudReports(since)
            : await gmailReports(account, since);
        for (const report of reports) {
          const text = report.text.toLowerCase();
          const byId = own.filter(
            (row) => row.messageId && text.includes(bareMessageId(row.messageId))
          );
          const matched = byId.length
            ? byId
            : own.filter((row) => recipientsOf(row).some((address) => text.includes(address)));
          for (const row of matched) {
            row.bounced ??= { id: report.id, reason: bounceReason(report.text, recipientsOf(row)) };
          }
        }
      } catch (error) {
        errors.push(`${account}: ${(error as Error).message}`);
      }
    }
    return errors.length ? errors.join(" ") : undefined;
  }

  async function icloudReports(since: number): Promise<Report[]> {
    return runIcloud((ctx) =>
      ctx.withImap(async (client) => {
        const lock = await client.getMailboxLock("INBOX");
        try {
          // SINCE is a date, not a time: the day before covers every time zone.
          const found = await client.search(
            {
              since: new Date(since - 24 * 60 * 60 * 1000),
              or: [{ from: "mailer-daemon" }, { from: "postmaster" }],
            },
            { uid: true }
          );
          const uids = (Array.isArray(found) ? found : []).slice(-REPORTS_CHECKED);
          const reports: Report[] = [];
          if (!uids.length) return reports;
          for await (const message of client.fetch(
            uids.join(","),
            { internalDate: true, source: { maxLength: REPORT_BYTES } },
            { uid: true }
          )) {
            const at = message.internalDate ? new Date(message.internalDate).getTime() : Date.now();
            if (at < since - CLOCK_SKEW_MS || !message.source) continue;
            reports.push({
              id: encodeImapId(ctx.account, "INBOX", message.uid),
              text: Buffer.from(message.source).toString("utf8"),
            });
          }
          return reports;
        } finally {
          lock.release();
        }
      })
    );
  }

  async function gmailReports(account: string, since: number): Promise<Report[]> {
    const { gmail } = needGmail();
    const after = Math.floor((since - CLOCK_SKEW_MS) / 1000);
    const list = await gmail.searchMessages(account, {
      query: `from:(mailer-daemon OR postmaster) after:${after}`,
      pageSize: REPORTS_CHECKED,
    });
    const reports: Report[] = [];
    for (const message of list.messages as Array<{ id: string; error?: string }>) {
      if (message.error) continue;
      const view = await gmail.getMessage(account, message.id, "RAW", REPORT_BYTES);
      reports.push({
        id: gmailId("message", account, message.id),
        text: String((view as { raw?: string }).raw ?? ""),
      });
    }
    return reports;
  }

  async function sendBatch(items: Array<{ draftId: string; revision: string }>) {
    const ids = items.map((item) => item.draftId);
    const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
    if (repeated) throw new Error(`${repeated} is in drafts twice.`);
    const hasIcloud = items.some((item) => !parseGmailId(item.draftId));
    const started = Date.now();
    const results: Array<SentRow | Record<string, unknown>> = [];
    let stoppedBy: string | undefined;
    let lastSend = started;
    const executeSends = async (smtp?: SmtpSession) => {
      try {
        for (const item of items) {
          if (stoppedBy) {
            results.push({
              draftId: item.draftId,
              sent: false,
              notAttempted: `Not sent, because the outcome of ${stoppedBy} is uncertain. Check Sent for it, then send the rest.`,
            });
            continue;
          }
          try {
            lastSend = Date.now();
            results.push(await sendOne(item.draftId, item.revision, smtp));
          } catch (error) {
            const uncertain = error instanceof SendFailure && error.uncertain;
            results.push({
              draftId: item.draftId,
              sent: false,
              error: (error as Error).message,
              ...(uncertain && { uncertain }),
            });
            if (uncertain) stoppedBy = item.draftId;
          }
        }
      } finally {
        smtp?.close();
      }
    };
    if (hasIcloud) {
      await runIcloud((ctx) => executeSends(ctx.drafts.openSmtpSession()));
    } else {
      await executeSends();
    }
    const sent = results.filter((row): row is SentRow => row.sent === true);
    let bounceError: string | undefined;
    let checkedAt: string | undefined;
    if (sent.length) {
      // Most rejections come back within seconds of the send.
      const wait = lastSend + bounceWaitMs - Date.now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      checkedAt = new Date().toISOString();
      bounceError = await markBounces(sent, started);
    }
    return {
      results,
      sent: sent.length,
      ...(results.length > sent.length && { notSent: results.length - sent.length }),
      ...(sent.length && {
        bounced: sent.filter((row) => row.bounced).length,
        // Bounces after this arrive as mail from mailer-daemon.
        bouncesCheckedAt: checkedAt,
        ...(bounceError && { bounceCheckError: bounceError }),
      }),
    };
  }

  // ---------------------------------------------------------------- Organizing

  tool(
    "mail_update",
    "Mark, flag, label or move messages (or Gmail threads), in any accounts. moveTo takes inbox, archive, junk, trash, or a folder or Gmail label name; a moved iCloud message gets a new ID, returned when the server reports it. Labels are Gmail's; iCloud mail has folders.",
    {
      ids: z.array(messageId()).min(1).max(100),
      read: z.boolean().optional().describe("Mark read, or unread."),
      flagged: z.boolean().optional().describe("Flag (Gmail: star), or remove the flag."),
      addLabels: z.array(z.string().min(1)).max(20).optional().describe("Gmail label names."),
      removeLabels: z.array(z.string().min(1)).max(20).optional().describe("Gmail label names."),
      moveTo: z.string().min(1).optional(),
    },
    "write",
    async (args) => {
      const ids = args.ids as string[];
      // Gmail updates run concurrently; iCloud updates stay serialized behind runIcloud.
      const results = await Promise.all(
        ids.map(async (id) => {
          try {
            const account = await accountOf(id);
            return account.kind === "gmail"
              ? await updateGmail(account.name, id, args)
              : await updateIcloud(id, args);
          } catch (error) {
            return { id, error: (error as Error).message };
          }
        })
      );
      return { results };
    }
  );

  async function updateGmail(account: string, id: string, args: any) {
    const { gmail } = needGmail();
    const parsed = parseGmailId(id)!;
    const kind = parsed.kind === "thread" ? "threads" : "messages";
    const add = await gmail.labelIdsFor(account, args.addLabels ?? []);
    const remove = await gmail.labelIdsFor(account, args.removeLabels ?? []);
    if (args.read !== undefined) (args.read ? remove : add).push("UNREAD");
    if (args.flagged !== undefined) (args.flagged ? add : remove).push("STARRED");
    const special = args.moveTo ? specialFolder(args.moveTo) : undefined;
    if (special === "inbox") {
      add.push("INBOX");
      remove.push("SPAM", "TRASH");
    } else if (special === "archive") {
      remove.push("INBOX");
    } else if (special === "junk") {
      add.push("SPAM");
      remove.push("INBOX");
    } else if (special && special !== "trash") {
      throw new Error(`Gmail mail cannot be moved to ${special}.`);
    } else if (args.moveTo && !special) {
      // Moving to a label, as Gmail does: label it and take it out of the inbox.
      add.push(...(await gmail.labelIdsFor(account, [args.moveTo])));
      remove.push("INBOX");
    }
    if (add.length || remove.length) {
      await gmail.modify(account, kind, parsed.id, [...new Set(add)], [...new Set(remove)]);
    }
    if (special === "trash") await gmail.trash(account, kind, parsed.id);
    return { id, updated: true };
  }

  async function updateIcloud(id: string, args: any) {
    return runIcloud(async (ctx) => {
      checkIcloudId(id);
      if (args.addLabels?.length || args.removeLabels?.length) {
        throw new Error("iCloud mail has folders, not labels; use moveTo.");
      }
      if (args.read !== undefined) {
        opResult(await (args.read ? imapMarkRead : imapMarkUnread)(id, ctx.imapDeps));
      }
      if (args.flagged !== undefined) {
        opResult(await (args.flagged ? imapFlagMessage : imapUnflagMessage)(id, ctx.imapDeps));
      }
      if (!args.moveTo) return { id, updated: true };
      const moved = opResult(
        await imapMoveMessageById(id, await icloudFolderPath(ctx, args.moveTo), ctx.imapDeps)
      );
      return { id, updated: true, ...(moved.id && { newId: moved.id }) };
    });
  }

  tool(
    "mail_manage_folder",
    "Create, rename or delete a folder (an iCloud mailbox or a Gmail label). Deleting a Gmail label keeps its mail; deleting an iCloud mailbox deletes the mail in it.",
    {
      account: z
        .string()
        .min(1)
        .optional()
        .describe("The account, as in list_accounts; required when there are several."),
      action: z.enum(["create", "rename", "delete"]),
      name: z.string().min(1).max(225).describe("The folder, or the new folder's name; '/' nests."),
      newName: z.string().min(1).max(225).optional().describe("For rename."),
    },
    "destructive",
    async (args) => {
      const accounts = await mailAccounts(args.account ? [args.account] : undefined);
      if (accounts.length > 1) {
        throw new Error(`Give account, one of: ${accounts.map((item) => item.name).join(", ")}.`);
      }
      const [account] = accounts;
      if (args.action === "rename" && !args.newName) throw new Error("Give newName to rename.");
      if (account.kind === "icloud") {
        return runIcloud(async (ctx) => {
          const deps = ctx.imapDeps;
          const result =
            args.action === "create"
              ? await imapCreateMailbox(args.name, deps)
              : args.action === "rename"
                ? await imapRenameMailbox(args.name, args.newName, deps)
                : await imapDeleteMailbox(args.name, deps);
          const done = opResult(result).info;
          invalidateIcloudMailboxes(ctx);
          return { account: account.name, done };
        });
      }
      const { gmail } = needGmail();
      if (args.action === "create") {
        const { label } = await gmail.createLabel(account.name, { displayName: args.name });
        invalidateGmailLabels(account.name);
        return { account: account.name, created: label.name };
      }
      const [labelId] = await gmail.labelIdsFor(account.name, [args.name]);
      if (args.action === "rename") {
        const { label } = await gmail.updateLabel(account.name, {
          labelId,
          displayName: args.newName,
        });
        invalidateGmailLabels(account.name);
        return { account: account.name, renamed: label.name };
      }
      await gmail.deleteLabel(account.name, labelId);
      invalidateGmailLabels(account.name);
      return { account: account.name, deleted: args.name };
    }
  );

  // ---------------------------------------------------------------- Settings and status

  if (icloud) {
    tool(
      "mail_settings",
      "Show the sending settings: the primary address new drafts send from, the iCloud sending addresses, display names and saved signatures. Give fields to change them. Gmail send-as addresses are managed in Gmail, but can have saved signatures and display names here; without one, Gmail mail goes out under the name Gmail or its sent mail shows.",
      {
        primaryAddress: z
          .string()
          .email()
          .optional()
          .describe("New primary address; one of the iCloud sending addresses."),
        addAddresses: emails("iCloud addresses to allow as senders."),
        removeAddresses: emails("iCloud addresses to stop sending from."),
        signature: z.string().max(4000).optional().describe("Saved signature; empty removes it."),
        signatureFrom: z
          .string()
          .email()
          .optional()
          .describe("Address the signature is for; default the primary address."),
        displayName: z
          .string()
          .max(100)
          .optional()
          .describe("Name recipients see, e.g. Shao Yu Huang; empty removes it."),
        displayNameFrom: z
          .string()
          .email()
          .optional()
          .describe(
            "Sending address the name is for, iCloud or Gmail; default every iCloud address."
          ),
        refresh: z
          .boolean()
          .optional()
          .describe("Rescan Sent for sending addresses and the inbox for custom-domain ones now."),
      },
      "write",
      async (args) =>
        runIcloud(async (ctx) => {
          if (args.primaryAddress || args.addAddresses?.length || args.removeAddresses?.length) {
            await ctx.saveSettings(applySettingsUpdate(ctx.settings, args));
          }
          if (args.signature !== undefined) {
            const from = args.signatureFrom ?? ctx.settings.primaryAddress;
            const others = (await sendsAs(icloudAccount!, from)) ? [] : await gmailAddresses();
            await ctx.saveSettings(applySignature(ctx.settings, from, args.signature, others));
          }
          if (args.displayName !== undefined) {
            const from = args.displayNameFrom;
            const others =
              !from || (await sendsAs(icloudAccount!, from)) ? [] : await gmailAddresses();
            await ctx.saveSettings(applyDisplayName(ctx.settings, args.displayName, from, others));
          }
          let discovery: { newlyAdded: string[]; suggested: string[] } | undefined;
          let discoveryError: string | undefined;
          const stale = !(
            Date.now() - Date.parse(ctx.settings.discoveredAt ?? "") <
            DISCOVERY_INTERVAL_MS
          );
          if (args.refresh || (stale && process.env.ICLOUD_MAIL_ADDRESS_DISCOVERY !== "off")) {
            try {
              const sent = await imapScanHeaders("sent", ["From"], ctx.imapDeps, 500);
              const inbox = await imapScanHeaders(
                "inbox",
                ["Delivered-To", "X-Original-To", "To", "Cc"],
                ctx.imapDeps,
                300
              );
              const result = mergeDiscovered(
                ctx.settings,
                sent.flatMap((row) => addressesIn(row.From ?? "")),
                inbox.flatMap((row) => Object.values(row).flatMap(addressesIn))
              );
              await ctx.saveSettings(result.settings);
              discovery = { newlyAdded: result.added, suggested: result.suggested };
            } catch (error) {
              discoveryError = (error as Error).message;
            }
          }
          const settings = ctx.settings;
          const gmailNames = Object.entries(settings.displayNames ?? {}).filter(
            ([address]) => !settings.addresses.some((item) => sameAddress(item, address))
          );
          return {
            primaryAddress: settings.primaryAddress,
            icloudAddresses: settings.addresses.map((address) => ({
              address,
              ...(displayNameFor(settings, address) && {
                displayName: displayNameFor(settings, address),
              }),
            })),
            ...(gmailNames.length && {
              gmailDisplayNames: Object.fromEntries(gmailNames),
            }),
            signatures: settings.signatures,
            ...(settings.excluded.length && { removedByUser: settings.excluded }),
            ...discovery,
            ...(discoveryError && { discoveryError }),
          };
        })
    );
  }

  tool(
    "mail_health_check",
    "Check that every mail account connects: iCloud IMAP and SMTP sign-in, and each Gmail account's access. Sends nothing.",
    {},
    "read",
    async () => {
      const status: Record<string, unknown> = {};
      const tasks: Array<Promise<void>> = [];
      if (icloud) {
        tasks.push(
          runIcloud(async (ctx) => {
            await ctx.withImap((client) => client.noop());
            const cfg = resolveSmtpConfig();
            const smtp = ctx.tlsTransport({
              host: cfg.host,
              port: cfg.port,
              secure: cfg.secure,
              auth: { user: cfg.user, pass: cfg.pass },
            });
            try {
              await smtp.verify();
            } finally {
              smtp.close();
            }
            status[ctx.account] = "ok";
          }).catch((error) => {
            status[icloud.account] = (error as Error).message;
          })
        );
      }
      for (const email of await gmailAccounts()) {
        tasks.push(
          needGmail()
            .gmail.profile(email)
            .then(() => {
              status[email] = "ok";
            })
            .catch((error) => {
              status[email] = (error as Error).message;
            })
        );
      }
      await Promise.all(tasks);
      return status;
    }
  );
}
