# 浏览器

`browser` 工具驱动一个无头 Chromium。Agent 使用异步 JavaScript
调用 QwenPaw 内置的 Browser SDK（不是 Playwright）；SDK 已以
`Browser` 形式注入作用域。

## 调用方式

工具只有一个参数 `code`：模块级异步 JavaScript。不带
`const`/`let`/`var` 的赋值会在同一会话的多次调用间保留，声明则
不会。`print(...)` 的输出会返回给模型。

```js
const browser = await Browser.connect();
const page = await browser.open("https://example.com");
let obs = await page.snapshot();          // 页面文本在 obs.text
print(obs.text.slice(0, 6000));
await page.getByRole("button", { name: "Search" }).click();
obs = await page.snapshot();              // 验证结果
```

按循环工作：用 `page.snapshot()` 感知页面，用语义定位器
（`getByRole`、`getByText` 等）执行动作，再重新快照确认。本轮没
观察到的事实不要陈述。

## 会话与身份

- 每个（工作区，会话）对应一个 worker 进程；响应周期结束时页面会
  释放，所以每轮都要重新 `browser.open(url)`。
  `browser.present(url)` 打开的页面在聊天生命周期内保留。
- 部署形态为无头浏览器 + 访客（无痕）身份。`Browser.connect()`
  接受 `{ identity: "auto" | "guest" }`；传 `"user"` 或 `"avatar"`
  会直接报错，不做隐式替换。
- 没有可见窗口：`browser.handoff()` 会报错。登录、验证码、双因素
  认证等步骤应停下来报告用户。

## 参考

完整 API 表面是封闭的（未列出的不存在），随内置 `browser` 技能
以 Browser SDK 手册形式分发；上下文压缩后 Agent 可重新加载该
技能。本页不再重复这份手册。
