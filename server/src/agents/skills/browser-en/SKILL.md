---
name: browser
description: "Drive a live headless browser with async JavaScript against QwenPaw's builtin Browser SDK. The full reference is below; re-load this browser skill after context compaction."
metadata:
  builtin_skill_version: "0.5"
  qwenpaw:
    emoji: "🌐"
    requires: {}
---

# Browser

Work with discipline: perceive the current page, act through the documented surface, then re-perceive before claiming success. State only facts observed in this turn. When stuck, a complete delivery is the step you are stuck on plus the partial results you have verified — never fill in content you did not observe just to produce a full answer.

Respect the human boundary: for login, captcha, 2FA, or any human-only step, stop and report to the user. The deployment is headless: browser.handoff() raises instead of opening a visible window, so there is nothing to hand off to. Never automate those flows. When the browser cannot finish, do not substitute data from another channel (such as the model built-in search) and still call it a browser result — state each fact's real source.

This is QwenPaw's builtin Browser SDK over playwright-core; it exposes a closed surface, and anything not listed does not exist. The complete reference is below; if needed and available, use `load_skill(name="browser")` to retrieve it.

<!-- BEGIN GENERATED: browser-manual -->

QwenPaw Browser SDK — complete reference. This is QwenPaw's OWN internal
SDK and this is the ENTIRE API; these are all the entrypoints. The SDK
is already in scope as Browser — call the methods below directly. Write
async JavaScript. Work in a loop: perceive -> act -> verify.

# Copy this shape:

const browser = await Browser.connect() // connect once; reused all session
const page = await browser.open("https://example.com") // open a page
let obs = await page.snapshot() // PERCEIVE — page text is obs.text
if (obs.text.length < 6000) {
print(obs.text)
} else { // Large page: read selectively instead of dumping everything.
const lines = obs.text.split("\n").filter((l) => l.includes("keyword"))
print(`${obs.text.length} chars total; ${lines.length} matching lines:`)
print(lines.slice(0, 80).join("\n"))
}
// For a focused count, use: await page.snapshot("keyword")
await page.getByRole("textbox", { name: "Search" }).fill("laptop") // ACT
await page.getByRole("button", { name: "Search" }).click() // ACT
obs = await page.snapshot() // VERIFY
print("Verified; inspect obs.text with the selective pattern above.")

Session state: this is a stateful session — variables assigned WITHOUT
declaration (browser = ..., page = ..., obs = ...) persist across calls,
so connect once and reuse them. const/let/var declarations do not persist.
If a call reports the session was reset, re-run await Browser.connect().

Backend: headless Chromium (playwright-core), guest incognito identity.
identity "user" and "avatar" are unavailable in this deployment and raise
instead of substituting. There is no visible window: handoff() raises an
ASK_HUMAN error. For login/captcha/2FA, stop and report to the user.

browser (orchestration):
await Browser.connect({ identity } = {}) -> browser
identity: "auto" | "guest" (default "auto" resolves to guest headless).
"user"/"avatar" raise capability_unsupported instead of substituting.
await Browser.connect(identity, { headerRefs }) sends extra headers on
every request. headerRefs maps a header name to a secret reference the
operator configured as QWENPAW_BROWSER_HEADER_<REF> (uppercased, "-"
becomes "_") on the host, e.g. { Authorization: "mysite" }. The value
never enters model code or process arguments. An unconfigured reference
fails the connect call. At most 8 headers.
await browser.open(url?) -> page
Reuses this session's active page when one exists; otherwise creates one.
Pages are released when the response cycle ends; call open(url) again
each cycle. Chromium reconnects automatically after cycle-end release.
await browser.present(url?) -> page
Open a page retained while the session stays active.
await browser.pages() -> list of { id, url, title, active }
await browser.switchPage(ref) / await browser.closePage(ref)
await browser.sessionStatus() -> { owner, variant, context, connected, identity }
await browser.close()

page (operation):
await page.goto(url) / goBack() / goForward() / reload() -> { url, title }
await page.keep() — retain this page across response cycles.
await page.waitForLoadState(state = "load", timeoutMs?)
state: "load" | "domcontentloaded" | "networkidle"
await page.waitForTimeout(ms) — capped at 30000.
await page.screenshot() -> { path } (PNG saved in the workspace)
await page.snapshot(query?) -> { text, matchCount }
await page.currentSurface() -> { url, title, loadState }
page.mouse.click(x, y) / mouse.wheel(dx, dy)
page.keyboard.press(key)

page.getByRole(role, { name }?) / getByText(text) / getByLabel(text) /
page.getByPlaceholder(text) / page.locator(css) -> locator (chainable)
page.frameLocator(css).locator(css) — one iframe level, no nesting

locator chain (synchronous, returns a locator):
getByRole/getByText/getByLabel/getByPlaceholder/locator(sel),
filter({ hasText }), nth(i), first, last (properties)

locator reads (await):
count() -> number, innerText() -> string, textContent() -> string | null,
allTextContents() -> string[], getAttribute(name) -> string | null,
inputValue() -> string, isVisible() -> boolean, isEnabled() -> boolean

locator actions (await; resolve to { evidence }):
click(), fill(v), type(v), press(key), check(), uncheck(),
setChecked(bool), selectOption(...values), hover(), dblclick(),
scroll(), focus(), blur(), clear(), waitFor(state), screenshot(),
boundingBox() -> { x, y, width, height } | null

Strict mode: a locator act requires exactly one match (use count() to
check). element_handle / raw CDP are unavailable.

If a locator fails, step DOWN one rung (do not jump):

1. semantic page.getByRole/getByLabel/getByText first choice
2. css page.locator(css)
3. coordinates: locator.boundingBox() first; screenshot to explore only
   when the element is absent from snapshot()

<!-- END GENERATED: browser-manual -->
