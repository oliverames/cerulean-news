import test from "node:test";
import assert from "node:assert/strict";
import { GoogleDecoder } from "google-news-url-decoder";

// package.json overrides the decoder's node-html-parser to a newer major version.
// This checks the decoder still finds the signature on a Google News article page.
test("the decoder reads the signature and timestamp from a Google News page", async (t) => {
  const html = `<!doctype html><html><body><c-wiz jsrenderer="x"><div jscontroller="aLI87" data-n-a-sg="SIG_abc-123" data-n-a-ts="1767312000"><p>Redirecting</p></div></c-wiz></body></html>`;
  t.mock.method(globalThis, "fetch", async () => new Response(html, { status: 200 }));
  const result = await new GoogleDecoder().getDecodingParams("CBMiExample");
  assert.deepEqual(result, { status: true, signature: "SIG_abc-123", timestamp: "1767312000", base64_str: "CBMiExample" });
});
