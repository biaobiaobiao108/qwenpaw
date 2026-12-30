---
name: browser
description: "用异步 JavaScript 调用 QwenPaw 内置 Browser SDK 驱动无头浏览器。完整参考在下方；上下文压缩后请重新加载此 browser skill。"
metadata:
  builtin_skill_version: "0.5"
  qwenpaw:
    emoji: "🌐"
    requires: {}
---

# 浏览器

保持工作纪律：先感知当前页面，再通过已列出的 API 动作，最后重新感知后才可声明成功。只能陈述本轮实际观察到的事实。卡住时的合格交付 = 说明卡在哪一步 + 已亲眼验证的部分结果；不要为了给出完整答案而补全你没有看到的内容。

尊重人工边界：登录、验证码、2FA 或任何必须由人完成的步骤，停下来向用户报告。当前部署是无头浏览器：browser.handoff() 会抛错而不是打开可见窗口，没有可交接的界面。绝不自动化这些流程。浏览器完不成时，不要拿其他渠道（如模型内置搜索）的数据顶替并仍说成浏览器结果—— 如实写明每个数据的来源。

这是 QwenPaw 基于 playwright-core 封装的 Browser SDK，只暴露下方列出的封闭 API：未列出的方法不存在。完整参考在下方；若上下文中不再保留，且技能目录中有 browser，可用 `load_skill(name="browser")` 重新加载。

<!-- BEGIN GENERATED: browser-manual -->

QwenPaw Browser SDK 完整参考。这是 QwenPaw 自己的内部 SDK，也是全部 API；
SDK 已以 Browser 形式在作用域内——直接调用下列方法。写 async JavaScript。
工作循环：感知 -> 动作 -> 复核。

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
