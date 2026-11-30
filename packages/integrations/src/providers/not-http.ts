/**
 * **The provider directories that make no HTTP request** — the one declared exemption from the
 * three HTTP-shaped provider censuses (TD-039 decision 7, S-31.2).
 *
 * `request-path.test.ts`, `redirect-refusal.test.ts` and `response-ceiling.test.ts` hold every
 * provider's HTTP client to an encoded path, a refused redirect and a bounded response body, and
 * `provider-config-url.contract.test.ts` every config URL to its scheme obligation. A
 * provider that speaks another protocol has none of the three to hold, and before S-31.2 no
 * exemption form existed: a directory with no HTTP client could only fail those files or be left
 * out by hand. This set is that form, and it is **closed**: `not-http.test.ts` refuses any entry
 * but the ones below, so a new HTTP provider cannot excuse itself from the censuses by being listed
 * here.
 *
 * Each entry carries its reason, and the reason names where the protocol's own equivalents are
 * asserted.
 */
export const NOT_HTTP_PROVIDERS: ReadonlyMap<string, string> = new Map([
  [
    'smtp',
    'SMTP over TLS through nodemailer: no fetch, no URL path, no redirect and no response body. ' +
      'Its equivalents — TLS before AUTH, the socket timeouts, a bounded message, one recipient — ' +
      'are asserted by test/contract/integrations/smtp.contract.test.ts.',
  ],
]);
