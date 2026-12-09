export interface SignaturePreferences {
  signatures?: Record<string, string>;
}

interface MailBody {
  from?: string;
  body?: string;
  htmlBody?: string | null;
  includeSignature?: boolean;
}

export interface SignatureResult<T extends MailBody> {
  mail: Omit<T, "includeSignature">;
  signature?: string;
}

interface ContactTokens {
  emails: Set<string>;
  urls: Set<string>;
  phones: string[];
  withoutEmailsLower: string;
}

const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;
const URL_RE = /(?:https?:\/\/|www\.)[^\s<>()[\]"'`\u3000-\u303f]+/gi;
const DATE_RE = /\b(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{4})\b/g;
const PHONE_RE = /\+?\(?\d[\d \t\-–—.()]{6,}\d/g;

export function signatureFor(preferences: SignaturePreferences, from: string): string | undefined {
  return Object.entries(preferences.signatures ?? {}).find(
    ([address]) => address.toLowerCase() === from.toLowerCase()
  )?.[1];
}

function nonEmptyLines(text: string): string[] {
  return text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

function normalized(text: string): string {
  return nonEmptyLines(text).join("\n");
}

function hasExactSignature(text: string, signature: string): boolean {
  const normSig = normalized(signature);
  if (!normSig) return false;
  return `\n${normalized(text)}\n`.includes(`\n${normSig}\n`);
}

function normalizeLineMatch(line: string): string {
  return line
    .normalize("NFKC")
    .toLowerCase()
    .replace(/\((\d+)\)/g, "$1")
    .replace(/(?<=\d)[\s\-–—.]+(?=\d)/g, "")
    .replace(/:\s+/g, ":")
    .replace(/\s+/g, " ")
    .trim();
}

function normalizeUrl(raw: string): string {
  return raw
    .replace(/^https?:\/\//i, "")
    .replace(/^www\./i, "")
    .replace(/[.,;:!?/]+$/, "")
    .toLowerCase();
}

function phonesMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const ca = a.replace(/^0+/, "");
  const cb = b.replace(/^0+/, "");
  if (ca.length < 8 || cb.length < 8) return false;
  if (ca === cb) return true;
  const [shorter, longer] = ca.length <= cb.length ? [ca, cb] : [cb, ca];
  return longer.endsWith(shorter);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasBoundedUrl(haystack: string, normalizedUrl: string): boolean {
  const pattern = new RegExp(
    `(?:^|[^a-z0-9@._-])${escapeRegExp(normalizedUrl)}(?:/)?(?=$|[\\s.,;:!?)\\]>'"\\u3000-\\u303f])`
  );
  return pattern.test(haystack);
}

function extractContactTokens(text: string): ContactTokens {
  const clean = text.normalize("NFKC");
  const emails = new Set<string>();
  const withoutEmails = clean.replace(EMAIL_RE, (match) => {
    emails.add(match.toLowerCase());
    return " ";
  });

  const urls = new Set<string>();
  const withoutUrls = withoutEmails.replace(URL_RE, (match) => {
    const norm = normalizeUrl(match);
    if (norm.includes(".")) urls.add(norm);
    return " ";
  });

  const phones: string[] = [];
  const withoutDates = withoutUrls.replace(DATE_RE, " ");
  for (const match of withoutDates.match(PHONE_RE) ?? []) {
    const digits = match.replace(/\D/g, "");
    if (digits.length < 8 || digits.length > 15) continue;
    if (!phones.some((existing) => phonesMatch(existing, digits))) {
      phones.push(digits);
    }
  }

  return { emails, urls, phones, withoutEmailsLower: withoutEmails.toLowerCase() };
}

function hasTrailingModifiedSignature(text: string, signature: string): boolean {
  const sigLines = nonEmptyLines(signature);
  // Single-line signatures rely on exact line match so prose mentioning a name never false-positives.
  if (sigLines.length < 2) return false;

  const headLines = nonEmptyLines(text);
  if (headLines.length === 0) return false;

  const tailLimit = Math.max(sigLines.length + 5, 10);
  const tailLines = headLines.slice(-tailLimit);

  // Check 1: every non-empty line of the saved signature appears in the trailing sign-off block.
  const normTail = tailLines.map(normalizeLineMatch).join("\n");
  if (sigLines.every((line) => normTail.includes(normalizeLineMatch(line)))) return true;

  // Check 2: at least 2 distinct contact tokens (email / URL / phone) from the saved signature
  // already appear in the trailing sign-off block.
  const sigTokens = extractContactTokens(signature);
  const totalSigTokens = sigTokens.emails.size + sigTokens.urls.size + sigTokens.phones.length;
  if (totalSigTokens < 2) return false;

  const tailTokens = extractContactTokens(tailLines.join("\n"));
  let matched = 0;
  for (const email of sigTokens.emails) {
    if (tailTokens.emails.has(email)) matched++;
  }
  for (const url of sigTokens.urls) {
    if (tailTokens.urls.has(url) || hasBoundedUrl(tailTokens.withoutEmailsLower, url)) matched++;
  }
  for (const phone of sigTokens.phones) {
    if (tailTokens.phones.some((candidate) => phonesMatch(phone, candidate))) matched++;
  }
  return matched >= 2;
}

function hasSignature(text: string, signature: string, heuristicText = text): boolean {
  return (
    hasExactSignature(text, signature) || hasTrailingModifiedSignature(heuristicText, signature)
  );
}

function plainSignature(body: string, signature: string): { text: string; applied: boolean } {
  // Only inspect the new message. A signature in quoted history does not count.
  const quote = body.search(
    /^(?:On .+ wrote:|在.+(?:寫道|写道)[：:]|>[^\n]*|[-]{2,}\s*Original Message\s*[-]{2,})\r?$/im
  );
  const head = quote < 0 ? body : body.slice(0, quote);
  if (hasSignature(head, signature)) return { text: body, applied: false };
  const signed = [head.trimEnd(), signature.trimEnd()].filter(Boolean).join("\n\n");
  return { text: quote < 0 ? signed : `${signed}\n\n${body.slice(quote)}`, applied: true };
}

function htmlText(html: string): string {
  return html
    .replace(/<br\s*\/?\s*>|<\/(?:div|p|li|tr|h[1-6])>/gi, "\n")
    .replace(/<\/(?:td|th)>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&#(\d+);|&#x([\da-f]+);|&(nbsp|amp|lt|gt|quot|apos);/gi, (_, decimal, hex, named) => {
      if (decimal || hex) {
        const code = parseInt(decimal || hex, decimal ? 10 : 16);
        return code <= 0x10ffff ? String.fromCodePoint(code) : "";
      }
      return (
        { nbsp: " ", amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" } as Record<string, string>
      )[named.toLowerCase()];
    });
}

function htmlTextWithLinks(html: string): string {
  const withLinks = html.replace(
    /<a\b[^>]*href=["']((?:mailto:|tel:|https?:\/\/)[^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    "$2 $1"
  );
  return htmlText(withLinks);
}

function htmlSignature(html: string, signature: string): { text: string; applied: boolean } {
  const quote = html.search(
    /<blockquote\b|<div\b[^>]*class=["'][^"']*(?:gmail_quote|yahoo_quoted)/i
  );
  const head = quote < 0 ? html : html.slice(0, quote);
  if (hasSignature(htmlText(head), signature, htmlTextWithLinks(head))) {
    return { text: html, applied: false };
  }
  const escaped = signature
    .trimEnd()
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
    )
    .join("<br>");
  const block = `<div data-poieti-signature="true" style="margin-top:1em">${escaped}</div>`;
  const closing = html.search(/<\/body\s*>|<\/html\s*>/i);
  const at = quote >= 0 ? quote : closing >= 0 ? closing : html.length;
  return { text: `${html.slice(0, at)}${block}${html.slice(at)}`, applied: true };
}

/** Apply before preview/save, never at send time; omitted body fields stay omitted. */
export function applySignatureToMail<T extends MailBody>(
  input: T,
  preferences: SignaturePreferences,
  defaultFrom: string
): SignatureResult<T> {
  const { includeSignature = true, ...mail } = input;
  const rawSignature = signatureFor(preferences, mail.from ?? defaultFrom);
  if (!includeSignature || !rawSignature?.trim()) return { mail };
  const signature = rawSignature.trimEnd();
  let appended = false;
  if (typeof mail.body === "string") {
    const result = plainSignature(mail.body, rawSignature);
    mail.body = result.text;
    appended ||= result.applied;
  }
  // An empty HTML body asks for no HTML part; leave it empty.
  if (mail.htmlBody) {
    const result = htmlSignature(mail.htmlBody, rawSignature);
    mail.htmlBody = result.text;
    appended ||= result.applied;
  }
  return { mail, ...(appended && { signature }) };
}

/** Apply before preview/save, never at send time; omitted body fields stay omitted. */
export function withSignature<T extends MailBody>(
  input: T,
  preferences: SignaturePreferences,
  defaultFrom: string
): Omit<T, "includeSignature"> {
  return applySignatureToMail(input, preferences, defaultFrom).mail;
}
