# 浏览器

`browser` 工具驱动无头 Chromium（playwright-core）。模型用异步 JavaScript 调用 QwenPaw 内置 Browser SDK，SDK 以 `Browser` 形式位于作用域内；不直接使用 Playwright API。

## 调用方式

工具只有一个参数 `code`：模块级异步 JavaScript。不带 `const`/`let`/`var` 的赋值在同一会话的多次调用间保留，声明不会。

```js
browser = await Browser.connect();
page = await browser.open("https://example.com");
let obs = await page.snapshot();          // 页面文本在 obs.text
print(obs.text.slice(0, 6000));
await page.getByRole("button", { name: "Search" }).click();
obs = await page.snapshot();              // 复核变化
```

按“感知 → 操作 → 验证”循环：用 `page.snapshot()` 读取当前页面，用语义定位器（`getByRole`、`getByText`、`getByLabel`）执行动作，再重新快照确认。导航失败（DNS、TLS、超时、文件不存在等）会抛出错误，不会静默成功。完整 API 由内置 `browser` 技能提供。

## 会话与资源

- 每个（工作区，会话）使用独立 worker 子进程，执行串行，单次 `code` 超时后终止 worker 并重置会话。
- 响应周期结束时关闭未保留的页面。若没有 `keep()` 或 `present()` 保留页面，Chromium 与 context 一并关闭；下次 `Browser.connect()` 或 `browser.open()` 自动重连。已释放的页面句柄返回过期提示。
- worker 空闲 600 秒、会话空闲 900 秒后由后台清扫回收。超时或崩溃后会话会重置，旧变量需要重新 `Browser.connect()` 并打开页面。
- 部署固定为无头 Chromium + 访客（无痕）身份；"user" 与 "avatar" 身份直接报错。没有可见窗口，`browser.handoff()` 会抛出 `ASK_HUMAN` 错误。登录、验证码、2FA 等需要人工完成的步骤应停止并告知用户。
- 启用安全沙箱时，worker 与 Chromium 运行在 bubblewrap 中：根文件系统只读、工作区可写、敏感路径与密钥目录被屏蔽、网络可用。沙箱启用但不可用时 `browser` 工具拒绝运行。

## 配置

全局 `~/.qwenpaw/config.json` 的 `browser` 段支持：

| 字段                       | 默认值  | 说明                                                                                      |
| -------------------------- | ------- | ----------------------------------------------------------------------------------------- |
| `idle_ttl_seconds`         | `600`   | worker 空闲回收时间（秒）                                                                 |
| `session_idle_ttl_seconds` | `900`   | 会话空闲回收时间（秒）                                                                    |
| `exec_timeout_seconds`     | `120`   | 单次 `browser(code)` 超时（秒）                                                           |
| `executable_path`          | `null`  | Chromium 可执行文件路径；依次回退到 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 和 PATH 上的 `chromium` / `chromium-browser` / `google-chrome` |

截图保存到工作区的 `browser_screenshot_<hash>.png`；输出超过 1 MiB 时完整内容保存到工作区文件并在错误中给出路径。
