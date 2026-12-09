import assert from "node:assert/strict";
import { test } from "vitest";
import { applySignatureToMail, withSignature } from "./signature.js";

const sender = "primary@example.com";
const signature = "Example Sender\nExample Company\nprimary@example.com\n+1 555 0100";
const preferences = { signatures: { [sender]: signature } };
const apply = (input: Parameters<typeof withSignature>[0]) =>
  withSignature(input, preferences, sender);

const cjkSender = "alice@acme.example";
const cjkSignature = [
  "王小明",
  "Acme",
  "alice@acme.example",
  "0912 345 678",
  "LINE: https://line.me/ti/p/example123",
].join("\n");
const cjkPreferences = {
  signatures: {
    [cjkSender]: cjkSignature,
    "short@acme.example": "Alice",
    "domain@acme.example": "Alice\nAcme\ndomain@acme.example\nhttps://acme.example",
    "digits@acme.example": "Alice\nhttps://acme.example/u/123456789",
  },
};
const applyCjk = (input: Parameters<typeof applySignatureToMail>[0]) =>
  applySignatureToMail(input, cjkPreferences, cjkSender);

test("new message gets the exact saved four-line signature, once across repeated edits", () => {
  const draft = apply({ from: sender, body: "陳主任您好：\n\n資料附上，謝謝！" });
  assert.equal(draft.body, `陳主任您好：\n\n資料附上，謝謝！\n\n${signature}`);
  assert.deepEqual(apply(draft), draft);
});

test("a manually included signature with CRLF and trailing spaces is preserved byte-for-byte", () => {
  const body = `謝謝！\r\n\r\n${signature.replaceAll("\n", "  \r\n")}\r\n`;
  assert.equal(apply({ body }).body, body);
});

test("quoted history does not suppress the new signature or move it below history", () => {
  const history = `On Tuesday, Peter wrote:\n${signature
    .split("\n")
    .map((s) => `> ${s}`)
    .join("\n")}`;
  const draft = apply({ body: `謝謝回覆。\n\n${history}` });
  assert.equal(draft.body, `謝謝回覆。\n\n${signature}\n\n${history}`);
  assert.deepEqual(apply(draft), draft);
});

test("HTML and plain-text alternatives agree, with HTML inserted inside body before quoted history", () => {
  const draft = apply({
    body: "謝謝！",
    htmlBody: "<html><body><p>謝謝！</p><blockquote>舊信</blockquote></body></html>",
  });
  assert.equal(draft.body, `謝謝！\n\n${signature}`);
  assert.match(
    draft.htmlBody,
    /Example Sender<br>Example Company<br>primary@example.com<br>\+1 555 0100<\/div><blockquote>/
  );
  assert.ok(draft.htmlBody.endsWith("</body></html>"));
  assert.deepEqual(apply(draft), draft);
  const withoutQuote = apply({ htmlBody: "<html><body>您好</body></html>" });
  assert.ok(
    withoutQuote.htmlBody.indexOf("Example Sender") < withoutQuote.htmlBody.indexOf("</body>")
  );
});

test("manually formatted HTML signature is not duplicated", () => {
  const htmlBody =
    '<p>Example Sender</p><p>Example Company</p><p><a href="mailto:primary@example.com">primary@example.com</a></p><p>+1&nbsp;555&nbsp;0100</p>';
  assert.equal(apply({ htmlBody }).htmlBody, htmlBody);
});

test("explicit opt-out and other sender addresses never acquire the Example Company signature", () => {
  assert.deepEqual(apply({ body: "Custom sign-off", includeSignature: false }), {
    body: "Custom sign-off",
  });
  assert.deepEqual(apply({ body: "Hello", from: "other@example.com" }), {
    body: "Hello",
    from: "other@example.com",
  });
});

test("attachment-only updates and removal of HTML do not create or replace any body", () => {
  const update = { expectedRevision: "revision", attachmentsToAdd: ["/tmp/brief.pdf"] };
  assert.deepEqual(apply(update), update);
  assert.deepEqual(apply({ htmlBody: null }), { htmlBody: null });
  assert.equal(applySignatureToMail(update, preferences, sender).signature, undefined);
});

test("modified signature with extra company/tax lines is detected and not duplicated (plain and HTML)", () => {
  const plainBody = [
    "陳主任您好，報價單如附件，謝謝！",
    "",
    "王小明 Alice Wang",
    "艾克米科技（Acme）",
    "統編：12345678",
    "alice@acme.example",
    "電話：0912-345-678",
    "LINE：https://line.me/ti/p/example123",
  ].join("\n");
  const plainResult = applyCjk({ body: plainBody });
  assert.equal(plainResult.mail.body, plainBody);
  assert.equal(plainResult.signature, undefined);

  const htmlBody = [
    "<p>陳主任您好，報價單如附件，謝謝！</p>",
    "<p>王小明 Alice Wang<br>艾克米科技（Acme）<br>統編：12345678<br>",
    '<a href="mailto:alice@acme.example">alice@acme.example</a><br>',
    "電話：0912-345-678<br>LINE：https://line.me/ti/p/example123</p>",
  ].join("");
  const htmlResult = applyCjk({ htmlBody });
  assert.equal(htmlResult.mail.htmlBody, htmlBody);
  assert.equal(htmlResult.signature, undefined);
});

test("abbreviated manual signature with same email and phone/URL is not duplicated", () => {
  const hyphenated = "好的，明天見。\n\nAlice\nalice@acme.example / 0912-345-678";
  const hyphenatedResult = applyCjk({ body: hyphenated });
  assert.equal(hyphenatedResult.mail.body, hyphenated);
  assert.equal(hyphenatedResult.signature, undefined);

  const intlPhone = "謝謝！\n\nalice@acme.example\n+886 912 345 678";
  assert.equal(applyCjk({ body: intlPhone }).mail.body, intlPhone);

  const bareLineUrl = "再麻煩確認，謝謝！\n\n0912-345-678\nLINE: line.me/ti/p/example123";
  assert.equal(applyCjk({ body: bareLineUrl }).mail.body, bareLineUrl);

  const htmlLinks =
    '<p>謝謝！</p><p>Alice | <a href="mailto:alice@acme.example">Email</a> | <a href="https://line.me/ti/p/example123">LINE</a></p>';
  const htmlLinksResult = applyCjk({ htmlBody: htmlLinks });
  assert.equal(htmlLinksResult.mail.htmlBody, htmlLinks);
  assert.equal(htmlLinksResult.signature, undefined);
});

test("mentioning only phone or only email in body prose still appends signature", () => {
  const phoneOnly = "明天到樓下請打 0912-345-678，謝謝！";
  const phoneResult = applyCjk({ body: phoneOnly });
  assert.equal(phoneResult.mail.body, `${phoneOnly}\n\n${cjkSignature}`);
  assert.equal(phoneResult.signature, cjkSignature);

  const emailOnly = "檔案請寄到 alice@acme.example，謝謝！";
  const emailResult = applyCjk({ body: emailOnly });
  assert.equal(emailResult.mail.body, `${emailOnly}\n\n${cjkSignature}`);
  assert.equal(emailResult.signature, cjkSignature);

  // Email domain matching the signature's website URL (or a subpage link on that domain)
  // must not false-positive as a second contact token.
  const sameDomain =
    "Please check https://acme.example/docs/pricing and reply to domain@acme.example.";
  const sameDomainResult = applyCjk({ from: "domain@acme.example", body: sameDomain });
  assert.equal(
    sameDomainResult.mail.body,
    `${sameDomain}\n\n${cjkPreferences.signatures["domain@acme.example"]}`
  );
  assert.equal(sameDomainResult.signature, cjkPreferences.signatures["domain@acme.example"]);

  // Digits embedded inside a URL must not double-count as a separate phone token.
  const digitsUrl = "Profile link: https://acme.example/u/123456789";
  const digitsResult = applyCjk({ from: "digits@acme.example", body: digitsUrl });
  assert.equal(
    digitsResult.mail.body,
    `${digitsUrl}\n\n${cjkPreferences.signatures["digits@acme.example"]}`
  );
});

test("contact details in the middle of a longer email do not suppress trailing signature", () => {
  const body = [
    "您好，",
    "我的聯絡方式為 alice@acme.example 或 0912-345-678。",
    "以下為本次會議十一個討論項目：",
    "1. 項目一",
    "2. 項目二",
    "3. 項目三",
    "4. 項目四",
    "5. 項目五",
    "6. 項目六",
    "7. 項目七",
    "8. 項目八",
    "9. 項目九",
    "10. 項目十",
    "11. 項目十一",
    "再麻煩確認，謝謝！",
  ].join("\n");
  const result = applyCjk({ body });
  assert.equal(result.mail.body, `${body}\n\n${cjkSignature}`);
  assert.equal(result.signature, cjkSignature);
});

test("single-line signature appearing in prose still appends, while standalone line dedupes", () => {
  const prose = "Hi Alice, thanks for the update!";
  const proseResult = applyCjk({ from: "short@acme.example", body: prose });
  assert.equal(proseResult.mail.body, `${prose}\n\nAlice`);
  assert.equal(proseResult.signature, "Alice");

  const signed = "Thanks for the update!\n\nAlice";
  const signedResult = applyCjk({ from: "short@acme.example", body: signed });
  assert.equal(signedResult.mail.body, signed);
  assert.equal(signedResult.signature, undefined);
});

test("modified signature only in quoted reply history still appends signature above history", () => {
  const quoted = [
    "在 2026年12月8日 寫道：",
    "> 王小明",
    "> 艾克米科技（Acme）",
    "> alice@acme.example / 0912-345-678",
  ].join("\n");
  const body = `收到，沒問題！\n\n${quoted}`;
  const result = applyCjk({ body });
  assert.equal(result.mail.body, `收到，沒問題！\n\n${cjkSignature}\n\n${quoted}`);
  assert.equal(result.signature, cjkSignature);

  const htmlQuoted =
    '<p>收到！</p><div class="gmail_quote"><p>王小明<br>alice@acme.example<br>0912-345-678</p></div>';
  const htmlResult = applyCjk({ htmlBody: htmlQuoted });
  assert.equal(htmlResult.signature, cjkSignature);
  assert.ok(htmlResult.mail.htmlBody.includes('data-poieti-signature="true"'));
  assert.ok(
    htmlResult.mail.htmlBody.indexOf('data-poieti-signature="true"') <
      htmlResult.mail.htmlBody.indexOf('class="gmail_quote"')
  );
});

test("applySignatureToMail reports signature only when actually appended", () => {
  const appended = applySignatureToMail({ body: "Hello" }, preferences, sender);
  assert.equal(appended.signature, signature);
  assert.equal(
    applySignatureToMail({ body: "Hello", includeSignature: false }, preferences, sender).signature,
    undefined
  );
  assert.equal(
    applySignatureToMail({ body: "Hello", from: "other@example.com" }, preferences, sender)
      .signature,
    undefined
  );
  assert.equal(
    applySignatureToMail({ body: appended.mail.body }, preferences, sender).signature,
    undefined
  );
});
