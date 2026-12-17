// Event facts and site address used in emails.
//   npm run test:event-info
// Official: 3–5 January 2027, Palais des Expositions – Pins Maritimes (SAFEX), Alger.

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_SITE_URL, EMAIL_BRAND, resolveSiteUrl } from "../lib/email/tokens";
import { EMAIL_TEMPLATES } from "../lib/admin/email-templates";
import { renderEmail } from "../lib/email/render";
import { EVENT_VARS } from "../lib/email/queue";

describe("event facts in emails", () => {
  test("branding and queued-email variables carry the official date and venue", () => {
    assert.equal(EMAIL_BRAND.eventDate, "3 – 5 janvier 2027");
    assert.ok(EMAIL_BRAND.eventVenue.includes("Palais des Expositions"));
    assert.ok(EMAIL_BRAND.eventVenue.includes("Pins Maritimes"));
    assert.equal(EVENT_VARS.eventDate, EMAIL_BRAND.eventDate);
    assert.equal(EVENT_VARS.eventVenue, EMAIL_BRAND.eventVenue);
  });

  test("no template renders an old date, venue or domain", () => {
    const vars = {
      firstName: "Amine", lastName: "B", fullName: "Amine B", email: "a@example.test",
      eventDate: EVENT_VARS.eventDate, eventVenue: EVENT_VARS.eventVenue
    };
    for (const t of EMAIL_TEMPLATES) {
      const out = renderEmail({ subject: t.subject, content: t.content, vars });
      const all = out.html + out.text;
      assert.equal(/2017|novembre|CIC Alger|bis-algeria/i.test(all), false, `${t.key} has an outdated fact`);
    }
  });
});

describe("site address in email links", () => {
  test("defaults to the app sub-domain", () => {
    assert.equal(DEFAULT_SITE_URL, "https://app.brandimpactsummit.org");
    assert.equal(resolveSiteUrl(undefined), DEFAULT_SITE_URL);
    assert.equal(resolveSiteUrl(""), DEFAULT_SITE_URL);
  });

  test("go-live is a one-variable change", () => {
    assert.equal(resolveSiteUrl("https://brandimpactsummit.org"), "https://brandimpactsummit.org");
    assert.equal(resolveSiteUrl("https://brandimpactsummit.org/"), "https://brandimpactsummit.org");
  });

  test("unsafe or odd values fall back to the default", () => {
    for (const bad of [
      "http://brandimpactsummit.org",
      "javascript:alert(1)",
      "https://user:pw@brandimpactsummit.org",
      "https://brandimpactsummit.org/path",
      "https://brandimpactsummit.org?x=1",
      "not a url"
    ]) {
      assert.equal(resolveSiteUrl(bad), DEFAULT_SITE_URL, bad);
    }
    assert.equal(resolveSiteUrl("http://localhost:3000"), "http://localhost:3000");
  });
});
