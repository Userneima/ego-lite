---
version: "2.3.1-local.1"
date: "2026-12-14"
---

# ego-browser usage guide

## Core concepts

- **User goal**: one task plus follow-up requests that continue it.
- **TaskSpace**: isolated tab workspace for one user goal.
- **Page**: a tab in a task space, labeled `p1`, `p2`, etc.
- **Round**: one Node.js script run via `ego-browser nodejs`. It shares Node
  globals and browser APIs below, not the shell cwd—use absolute paths.

## Rules

- **This is not Playwright.** Use only the TaskSpace, Page, FileChooser, mouse,
  and keyboard APIs here (`help()` lists all). Do not assume `locator()`,
  `getByRole()`, `context()`, `expect()`, or `route()` exist; use
  `page.evaluate()` or `page.cdp()`. Never import Playwright or launch another
  browser.
- **One goal, one space.** Create another only when asked. If a Page hangs or
  times out, recover in the same space rather than starting a new one.
- **Stop when the user takes over.** When the user takes control or ends the
  task, stop; do not retry or work around it. Hand control off via
  "When the user must act"; never guess credentials.
- **Do not close the user's Pages.** Pages marked `(user)` (`openedBy: "unknown"`)
  belong to the user; you may read/operate them, never close them unless asked.
- **When a goal finishes, call `task.finish({ keep: [] })` in a new round.** Do
  not ask whether to keep Pages, and skip `finish()` if stopped on error or
  user takeover.
- **Before clearing cookies, cache, or storage, read
  `references/clearing-state.md`.** Profile-wide CDP commands
  (`Network.clearBrowserCookies`, `Network.clearBrowserCache`,
  `Storage.clearCookies`, `Network.getAllCookies`, `Storage.getCookies`) are
  blocked at runtime by default; use single-site CDP or pass
  `{ allowProfileWide: true }` only after explicit user approval.

## Quick start

<!-- platform: windows -->

### Bash, Zsh, Git Bash

<!-- /platform -->

```bash
ego-browser nodejs <<'EOF'
const task = await createTaskSpace("inspect example page");
const page = task.page("p1");
await page.goto("https://example.com");
console.log(await page.snapshot());
EOF
```

`createTaskSpace()` opens `p1` (blank tabs such as `about:blank` and
`chrome://new-tab-page/` are recognized uniformly). Finish when done:

```bash
ego-browser nodejs <<'EOF'
const task = await useTaskSpace("inspect example page");
await task.finish({ keep: [] });
EOF
```

<!-- platform: windows -->

### PowerShell

Save a UTF-8 `.mjs` file and run with forward slashes:

```powershell
ego-browser nodejs -e "await import('file:///C:/Users/<name>/ego/task.mjs')"
```

Never pass multi-line scripts, double quotes, or non-ASCII text to `-e`.

### cmd

```bat
ego-browser nodejs < C:\Users\<name>\ego\task.mjs
```

### Script files for later rounds

Write a new complete script per round (`round-01.mjs`, `round-02.mjs`) inside one
timestamped folder, e.g. `C:/Users/<name>/ego/goal-YYYYMMDD-HHMM/`.

<!-- /platform -->

## Continuing across rounds

### Later rounds

JavaScript variables are lost between rounds, but the space, its tabs, and Page
labels remain. Resume by exact space name:

```js
const task = await useTaskSpace("trip");
const page = task.page("p1");
await page.fill("@21", "user@example.com");
await page.click("loc=role:button[name='Sign in']");
await page.waitForSelector("loc=role:button[name='Sign in']", {
  state: "hidden",
});
console.log(await page.snapshot());
```

Batch independent actions and their final wait in one round, print `snapshot()`
last (cheaper than screenshots), and go straight to `finish()` once verified.

### The last line of script output

Output ends with space state and open Pages:
`[7 "trip" ready: p1 "Flights", p3 "Seat map" (new from p1); 9 "notes" finished: p2 "Sign in" (user)]`.

- `ready`: use labels directly.
- `finished`: claim first via `claimTaskSpace()`.
- `user_control`: wait for user handback.
- `closed`: space ended; start a new one if needed.

`(user)` = user-opened Page; `(new from p1)` = new Page opened by `p1` not yet
used in this script.

### When the user sends a new message

Start a new `createTaskSpace(name)` for an unrelated goal. If the message
is a follow-up to that goal: find its space by name and continue there if it
still exists, whatever state it was left in (resuming kept/handed-off spaces
only once user confirmation or control allows):

```js
const NAME = "trip";
const entry = (await listTaskSpaces()).find((s) => s.name === NAME);
const task = !entry
  ? await createTaskSpace(NAME)
  : entry.ownership === "user"
    ? await claimTaskSpace(NAME) // only for this goal's finished space (kept Pages) or after explicit user permission
    : entry.ownership === "agentDelegatedToUser"
      ? await takeOverTaskSpace(NAME) // only after the user hands back or confirms continuation
      : await useTaskSpace(NAME);
console.log(await task.tabs());
```

## Observing and operating pages

### Choosing elements from a snapshot

Take a snapshot first. After the page changes, take a new snapshot before reusing
refs. Accepted targets: `@21` / `ref=21`, `text=...`, `loc=css:` or raw CSS,
`loc=role:<role>[name="..."]`, `loc=href:`, `xpath=...`. Selectors must match
one node. Use `page.snapshot({ scope: "full_page" })` for full scroll or
`page.snapshot({ scope: "subtree", root: "@12" })` for an iframe or region.

### Waiting for the result

`goto()` already awaits `load`. When you need to wait for a page change or
late-loading content, wait on a condition you know: `waitForURL()` for a URL
change, `waitForSelector()` for an element state (`attached`, `detached`,
`visible`, `hidden`), or `waitForFunction()` for other state. Avoid
`waitForTimeout()`, and never guess URLs or selectors.

`waitForFunction()` takes `(fn, arg, options)` (pass `undefined` if no arg) and
resolves to `true`; read data afterwards with `evaluate()`:
`await page.waitForFunction(() => window.ready, undefined, { timeout: 5000 });`

`click()`, `fill()`, `hover()`, and `dragAndDrop()` auto-scroll.
`selectOption()` accepts value, `{ label }`, `{ index }`, array, or `null`/`[]`.

### Screenshots, mouse, and keyboard

For canvas/rich editors lacking DOM, capture a screenshot (`timeout` optional):

```js
const path = await page.screenshot({ path: "/abs/shot.png", timeout: 8000 });
```

With an explicit `{ timeout }`, screenshot capture is read-only (does not stop
pending navigations) and safe to retry with a larger `{ timeout }` or smaller
`{ clip }`.

Use CSS-pixel coordinates for `page.mouse.click/move/down/up/wheel` (pass a
3–6 word `{ label }` for user visibility; hover/click scroll area before
`mouse.wheel()`). Keys follow Playwright chords (`ControlOrMeta`); use
`keyboard.paste(textOrRich)` on macOS/Windows to preserve clipboard.

## Managing Pages and control

### Using several Pages

Reuse your own `goto()` Page instead of spawning extra tabs; open `task.newPage()`
only for parallel work (<= 5 Pages; close extras via `page.close()`). Use
`task.pages()`, `task.tabs()`, or read-only `await inspectTaskSpaces()` for
local lifecycle metadata (`createdAt`, `lastActivityAt`, `idleMs`, `source`).

### When the user must act

Pre-set supported permissions via `Browser.setPermission`. For a login
without credentials from the user, a CAPTCHA, human verification, two-factor
authentication, or another manual step, call `await task.handOff()`, end the
round, and tell the user what to do.

After the user confirms it is done, resume the same space:

```js
const task = await takeOverTaskSpace("trip");
const userPage = task.userPage();
```

Use `waitForControl()` only if the current script must block until handback.

### Finishing when done

Wait for `finish()` to complete before reporting to the user:

```js
const task = await useTaskSpace("trip");
await task.finish({ keep: [] }); // default: close agent Pages
// await task.finish({ keep: ["p2"] }); // only if user asked or result must stay
```

If user Pages remain, `finish({ keep: [] })` leaves the space open for the user.
Do not keep working in a finished space before reporting to the user.

## Popups, dialogs, and files

Arm waiters before triggering clicks:

- Popup: `const p = page.waitForEvent("popup"); await page.click(...); const popup = await p;` (or read `receipt.popups`).
- JS dialog: `receipt.dialog` surfaces `alert`/`confirm`/`prompt`; handle with `await page.acceptDialog(text?)` or `await page.dismissDialog()`.
- Upload: `await page.setInputFiles("input[type=file]", ["/abs/file.pdf"])` or `page.waitForFileChooser({ timeout })` -> `chooser.setFiles(paths)`.
- Download: `const d = page.waitForEvent("download"); await page.click(...); await (await d).saveAs("/abs/out.pdf");` before round end. Do not set download dirs via CDP.

## Page code and requests

- **`page.evaluate(fnOrString, argument?, { timeout? })`**: runs inside the web
  page (no Node closures; JSON-serializable input/output). Pass `undefined`
  before `{ timeout }` when omitting `argument`:
  `await page.evaluate(() => document.title, undefined, { timeout: 5000 })`.
- **`page.fetch(url, options)`**: runs `window.fetch()` with page cookies/CORS;
  `{ saveAs: "/abs/file" }` writes binary responses directly.
- **`page.cdp()` / `task.cdp()`**: prefer Page methods first. CDP invalidates
  snapshot refs. Pass `{ allowProfileWide: true }` only for user-approved
  profile-wide cookie/cache commands. Call `help()` or `help("Page.click")`
  for full option schemas (do not wrap `help()` in `console.log()`).

## Troubleshooting and special cases

- **No heredoc / no shell env**: use `ego-browser nodejs -e '...'` when heredoc
  is blocked; scripts do not inherit shell `process.env`—inline inputs or use
  dynamic `await import("node:fs/promises")`.

<!-- platform: windows -->

- **PowerShell / cmd pitfalls**: use `.mjs` UTF-8 files (PowerShell 5.1 pipes
  corrupt UTF-8) and forward slashes in Windows file paths.

<!-- /platform -->

- **Browser permissions**: call `page.cdp("Target.getTargetInfo")` then
  `page.cdp("Browser.setPermission", { permission: { name }, setting: "denied"|"granted", origin, browserContextId })`
  (only `granted` when user explicitly approves).
- **Resuming another space**: if `createTaskSpace(name)` throws
  `EGO_TASK_SPACE_NAME_IN_USE`, check whether you finished your own space earlier.
  **You need to enter another space that belongs to the user or whose task has ended.**
  Claim it only when the user explicitly asks (`listTaskSpaces()` -> `claimTaskSpace(id)`).
  Check `help("profiles")` only when the user names a specific profile.
- **Selectors & console**: unquoted `text=...` is case-insensitive substring;
  `text="..."` is exact. `>> nth=N`, `:has-text("...")`, `:text-is("...")` work;
  most other Playwright syntax does not. Subtree snapshot handles iframes.
  `Runtime.consoleAPICalled` stays hidden unless `await page.cdp("egoAutomated.disable")`
  is called first. Do not pass `sessionId` inside CDP `params`.
