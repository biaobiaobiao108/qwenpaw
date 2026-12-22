# Browser

The `browser` tool drives a live headless Chromium. The Agent writes
async JavaScript against QwenPaw's built-in Browser SDK (not
Playwright); the SDK is already in scope as `Browser`.

## Call shape

The tool takes a single argument, `code`: module-level async
JavaScript. Assign variables **without** `const`/`let`/`var` to keep
them across calls in the same session; declarations do not persist.
`print(...)` output is returned to the model.

```js
const browser = await Browser.connect();
const page = await browser.open("https://example.com");
let obs = await page.snapshot();          // page text is obs.text
print(obs.text.slice(0, 6000));
await page.getByRole("button", { name: "Search" }).click();
obs = await page.snapshot();              // verify the result
```

Work in a loop: perceive with `page.snapshot()`, act through semantic
locators (`getByRole`, `getByText`, ...), then re-snapshot to confirm.
State only facts observed in this turn.

## Session and identity

- One worker process per (workspace, session); pages are released when
  the response cycle ends, so call `browser.open(url)` again each
  cycle. `browser.present(url)` retains a page for the chat lifetime.
- The deployment is headless with a guest (incognito) identity.
  `Browser.connect()` accepts `{ identity: "auto" | "guest" }`;
  `"user"` and `"avatar"` raise an error instead of substituting.
- There is no visible window: `browser.handoff()` raises. For login,
  captcha or 2FA steps, stop and report to the user.

## Reference

The complete API surface is closed (anything not listed does not
exist) and ships with the built-in `browser` skill as the
Browser SDK manual; the Agent can re-load that skill after context
compaction. This page intentionally does not duplicate it.
