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
- When the security sandbox is enabled, the worker and Chromium run inside bubblewrap with a read-only root, writable workspace, denied sensitive and secret paths, and network access. If the sandbox is enabled but unavailable, the `browser` tool refuses to run.

## Settings

The `browser` block of global `~/.qwenpaw/config.json` supports:

| Field                      | Default | Description                                                                                                                    |
| -------------------------- | ------- | ------------------------------------------------------------------------------------------------------------------------------ |
| `idle_ttl_seconds`         | `600`   | Idle worker reclamation time in seconds                                                                                        |
| `session_idle_ttl_seconds` | `900`   | Idle session reclamation time in seconds                                                                                       |
| `exec_timeout_seconds`     | `120`   | Timeout in seconds for one `browser(code)` call                                                                                 |
| `executable_path`          | `null`  | Chromium executable path; falls back to `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, then `chromium`, `chromium-browser`, or `google-chrome` on PATH |

Screenshots are saved to the workspace as `browser_screenshot_<hash>.png`; output over 1 MiB is saved to a workspace file whose path is returned in the error.
