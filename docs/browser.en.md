# Browser

The `browser` tool drives headless Chromium (playwright-core). The Agent writes async JavaScript against QwenPaw's built-in Browser SDK, which is in scope as `Browser`; it does not call the Playwright API directly.

## Call shape

The tool takes one argument, `code`: module-level async JavaScript. Assign variables without `const`/`let`/`var` to keep them across calls in the same session; declarations do not persist.

```js
browser = await Browser.connect();
page = await browser.open("https://example.com");
let obs = await page.snapshot();          // page text is obs.text
print(obs.text.slice(0, 6000));
await page.getByRole("button", { name: "Search" }).click();
obs = await page.snapshot();              // verify the change
```

Work in a loop: perceive with `page.snapshot()`, act through semantic locators (`getByRole`, `getByText`, `getByLabel`), then snapshot again to verify. Navigation failures (DNS, TLS, timeout, missing file) throw instead of reporting success. The complete API ships with the built-in `browser` skill.

## Session and resources

- Each (workspace, session) has its own worker subprocess with serialized execution; when one `code` call exceeds its timeout, the worker is stopped and the session resets.
- Response-cycle end closes pages that were not kept. When no `keep()` or `present()` page remains, Chromium and its context close; the next `Browser.connect()` or `browser.open()` reconnects automatically. Handles to released pages return a stale-state error.
- A background sweep reclaims idle workers after 600 seconds and idle sessions after 900 seconds. After a timeout or crash the session is reset; variables from the old worker are gone and the Agent must reconnect and reopen the page.
- The deployment is always headless Chromium with a guest (incognito) identity; `user` and `avatar` identities raise an error. There is no visible window, so `browser.handoff()` raises `ASK_HUMAN`. Stop and report to the user for login, captcha, or 2FA.
- When the security sandbox is enabled, the worker and Chromium run inside bubblewrap with a read-only root, writable workspace, denied sensitive and secret paths, and network access. If the sandbox is enabled but unavailable, the `browser` tool refuses to run. Navigation goes through a loopback validation proxy that resolves DNS once and blocks metadata and link-local targets, closing the DNS-rebinding gap between a pre-check and Chromium's own resolution; set `QWENPAW_BROWSER_PROXY=off` on LAN-only deployments that have no cloud metadata service.

## Settings

The `browser` block of global `~/.qwenpaw/config.json` supports:

| Field                      | Default | Description                                                                                                                    |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `idle_ttl_seconds`         | `600`   | Idle worker reclamation time in seconds                                                                                        |
| `session_idle_ttl_seconds` | `900`   | Idle session reclamation time in seconds                                                                                       |
| `exec_timeout_seconds`     | `120`   | Timeout in seconds for one `browser(code)` call                                                                                 |
| `executable_path`          | `null`  | Chromium executable path; falls back to `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, then `chromium`, `chromium-browser`, or `google-chrome` on PATH |

## Web fetch (web_fetch)

The `web_fetch` tool fetches a single page or PDF and returns its Markdown without executing JavaScript, which suits static pages, documentation, and API output. It runs the firecrawl-blood binary (`fcb`, AGPL-3.0, see `/usr/share/doc/firecrawl-blood/` in the image) pinned by version and SHA256. Parameters are `url` (required), `format` (`markdown` / `html` / `links`), `include_tags` / `exclude_tags` (CSS selectors), `headers` (at most 8 literal name/value entries), and `header_refs` (at most 8 entries mapping a header name to a reference). `header_refs` resolves values host-side from `QWENPAW_BROWSER_HEADER_<REF>` environment variables, the same mechanism as the browser tool's `Browser.connect('auto', { headerRefs: { Authorization: 'mysite' } })`; use it for credentials the model was not given, and it wins over a same-named literal header. Literal `headers` values travel in fcb's argv. Bodies over 50 KB are truncated with a hint to narrow with selectors. Pure-JS pages return empty content or fail; use the `browser` tool for those. Cloud metadata addresses (169.254.169.254, 100.100.100.200, and link-local IPv6) are blocked by `fcb` after DNS resolution and on every redirect; loopback and LAN addresses are allowed. `QWENPAW_FCB_PATH` overrides the binary path; when it is missing the tool errors and says so. The same binary backs two companion tools: `web_map` lists a site's URLs (optionally filtered by a `search` substring, up to 1000 URLs), and `web_crawl` saves up to 200 pages (depth up to 5, 16 MiB total) as Markdown files under `.qwenpaw-crawl/<timestamp>/` in the workspace. `web_crawl`'s `search` keeps only URLs containing the substring; the root page is always fetched.

Screenshots are saved to the workspace as `browser_screenshot_<hash>.png`; output over 1 MiB is saved to a workspace file whose path is returned in the error.
