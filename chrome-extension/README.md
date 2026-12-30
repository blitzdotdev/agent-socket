# Agent Socket — Chrome Extension

Connect any AI agent that can send HTTP requests (Claude Code, Codex,
Cursor, …) to **browser tabs you choose**, each with its own link. The extension acts as an agent-socket *app*: it opens a WebSocket
to the relay, registers a toolset bound to that tab, and gives you a
paste-able URL. Paste the URL into your AI chat and the AI can click, fill,
read, evaluate, and screenshot the page on your behalf.

While a tab is connected it shows an in-page "AI has access to this tab" bar
(last tool and when, time left + **Stop**), and its toolbar icon turns from
the unplugged loop into the socket, with an "AI" badge. Stop, the popup's **Disconnect tab**, closing the tab, or the
session timer running out ends the session and kills the URL.

**Several tabs.** Each tab you connect (up to 10 at once) gets its own
session: its own URL, bar, badge, timer, allowed sites and activity-log
group. A URL only ever reaches its own tab, and ending one session leaves the
others running. The popup is about the tab in front: on a connected tab it
shows that tab's session (headline, the plug and socket, **Copy connection
link** or the message box once the AI is working, and rows for Auto-stop, Site
access, Other tabs and Activity that open their own pages); on any other tab it
shows **Connect this tab**. The Other tabs page lists the connected tabs, each
with **Show** and **Stop**, plus **Stop all**. Settings are behind the gear.
After a background-worker restart every connected tab resumes its own URL.

- Settings (relay URL, registry URL, default timer, activity detail) apply to
  new sessions; a live session keeps the relay and registry it started with.
- Incognito tabs can't be connected, so nothing about them is stored.
- Turning off the extension's site access (chrome://extensions → Details →
  Site access) ends every session; the popup says why.
- Separate Chrome profiles run separate copies of the extension with their
  own storage and sessions; nothing is shared between them.
- The "/eval is disabled on CSP-strict sites" warning shows only for a
  connected tab whose page blocks running code without user scripts.

The popup and activity page use [Inter](https://github.com/rsms/inter)
(`fonts/InterVariable.woff2`, SIL Open Font License 1.1, see
`fonts/LICENSE.txt`). The in-page bar uses the system sans-serif font
instead: loading our font inside web pages would mean exposing it as a web
accessible resource, which lets any site detect the extension.

## Activity log

Every tool call the AI makes (refused ones too) and every session event
(connected, stopped, timer changed, site allowed, link changed) is written to
a log in `chrome.storage.local`, on this computer only. The popup's
**Activity** card shows the last three actions; **Open activity log** opens
`activity.html`: entries grouped by session, newest first, each with time,
site, tool, a short description, status and duration; click one for its
details. Delete one entry (×), a session, or everything, filter, or export as
JSON. Entries older than 7 days are pruned (and the oldest beyond 1,500).

How much is kept is the **Activity log detail** setting:

- **Summary (typed text hidden)**, the default: the tool's target (selector,
  URL, query) as is; text the AI typed or sent becomes its length
  (`fill #email (16 chars)`); `/eval` code is cut to 200 characters. No results.
- **Full detail**: also what the AI typed and the first 1,000 characters of
  each result (screenshots become `[image 312 KB]`). Values typed into
  password fields (or by a `/fill` that failed, so the field's type is
  unknown), or sent under names like `password` or `token`, are always
  hidden.
- **Tool + result only**: the tool, status and timing.

At every level a sealed secret (`/eval` with `seal: true`, `/fill` with `sealed`, any `sealed` value) is recorded as `[sealed]`, never its value or ciphertext.

The session URL, token and resume secret are never logged; entries carry the
session id (the public part) to group them. The pure formatting and storage
code is `lib/activity.js`.

## Session timer and site lock

- **Timer.** A session stops 60 minutes after Connect. The default length
  is in the popup's Settings (15 min, 30 min, 1 h, 2 h, 4 h, 8 h, No limit).
  The popup's Auto-stop row shows the time left; its page has "Auto-stop in
  42:10" with **Stop now**, **Change** (a new length from now) and **No timer**
  (no limit for this session); the bar
  shows "42 min left"; both turn red in the last minute. The deadline is
  saved with the session and enforced with `chrome.alarms`, so it holds
  across service-worker restarts and keeps counting while the relay is
  unreachable. Expiry is the same clean Stop as the Stop button. `/page_info`
  returns `session_ends_at` (ISO, or null).
- **Site lock** (on by default). Tools act only while the tab is on an
  allowed origin (scheme + host + port): at first the tab's origin at
  Connect. Every tool call checks the tab's current URL first, so links the
  AI clicked, redirects, `/eval` setting `location`, and the user browsing
  elsewhere are all caught; page code then runs pinned to the document that
  was checked (`documentIds`), so a navigation in between makes the call fail
  (409 `page_changed`) instead of running on the next site. Elsewhere, calls
  return 403 `origin_not_allowed` naming the tab's host, without touching the
  page, and `/navigate` refuses targets outside the allowed set (the
  local/private-host guard applies too). The registry tools
  (`/registry_search`, `/registry_get`, `/registry_submit`) don't touch the
  page and keep working while paused. `/page_info` returns `allowed_origins`
  (or `"any"`).
- **Paused.** The bar turns blue: "AI paused: tab left github.com ·
  [Allow mail.google.com] [Stop]"; the popup shows the same, the allowed
  sites (removable), and **Let the AI use other sites in this tab** (per
  session; its default for new sessions is in Settings, off). Allow adds that
  exact origin for this session. Allow reacts only to real clicks
  (`isTrusted`), and the bar's only while the page isn't covering it
  (IntersectionObserver v2); otherwise it points to the toolbar icon.
- **The AI asks to open another site.** A refused `/navigate` stays as a
  request for 10 minutes: the bar says "AI wants to open mail.google.com ·
  [Allow mail.google.com] [No] [Stop]" and the popup shows the page it asked
  for. Allow adds that origin for this session and opens the page in the
  tab; No drops the request. The refusal tells the AI about the button. The
  same real-click rules apply.
- **Tools follow the tab.** On an allowed site with another host than the
  loaded tools, the extension fetches that site's registry profile (plus a
  kept local profile) and swaps the session's tools with `updateTools()`, on
  the same link; back on the first site, its tools come back. A paused tab
  keeps the loaded tools.

The relay holds a dropped connection's session for 24 hours, so the URL
survives network loss, laptop sleep and service-worker restarts: the bar
says "AI access: reconnecting…" meanwhile, and a restarted worker that can't
reach the relay yet keeps the link and keeps retrying. If a drop outlasts the
24 hours (or the relay lost the session), the extension gets a new URL and
the old one is dead. It then
says so until you copy the new one or the AI uses it: the bar turns amber
("Link changed — paste the new link into your AI chat", with **Copy link**
and **Stop**), the badge reads "NEW", and the popup shows a banner with the
new link and why it changed. The popup's Settings list the last few
connection events (drops, close codes, resumes), kept in memory only.

## What it exposes

**Universal tools** (work on any site, registered on every connection):

| Path | What it does |
| --- | --- |
| `POST /eval` | Run arbitrary JS in the page's main world. The escape hatch — use this first on unfamiliar sites to find selectors. With `seal: true`, the returned string comes back sealed (below). |
| `POST /page_info` | URL, title, host, viewport, scroll position, short text excerpt; `on_screen` (whether the person can see the page now), `frames` (pages embedded in it), `session_ends_at` and `allowed_origins`. |
| `POST /say`, `GET /read` | Answered by the relay, as on every app that shows messages ([docs/protocol.md](../docs/protocol.md#messages-in-an-app)). What an agent says reaches the person, in the bar and the popup, and the other agents on the tab. With `options` it is a question they answer with one tap, with `wait: true` a typed one; the answer is the call's result (`{ answer }`, after a 202). |
| `POST /notify` | Chrome. The extension's own: the same as `/say`, and also a system notification, for when the person is away from the tab. Off until they turn on notifications in Settings (`409 notifications_off`). |
| `POST /pop_out` | Chrome. Moves the tab into its own small window, without reloading, so switching tabs elsewhere doesn't pause it (while part of that window is in sight). `width`, `height`; `{"back": true}` puts it back. |
| `POST /dom_query` | `querySelectorAll`, returns tag/id/classes/text/attrs of matches. |
| `POST /click` | Click first element matching a selector. |
| `POST /fill` | Fill an `<input>` / `<textarea>` / `contenteditable`. Dispatches input+change so React/Vue notice. Takes `sealed` instead of `value` for a secret (below). |
| `POST /set_files` | Put files into an `<input type=file>` (`append: true` keeps the ones there) or drop them on a drop zone (`drop: true`, or any other element): `{ selector, files: [{ name, type, data }] }`, `data` base64. The extension's own code sets them, so it works where `/eval` can't (Safari, Trusted Types, a strict CSP). The files come with the call (at most 1 MiB in all, about 750 KB of files); the extension fetches nothing. The activity log keeps their names and sizes, not their contents. |
| `POST /wait_for` | Poll a selector until present (or absent), with timeout. |
| `POST /navigate` | Navigate the connected tab to an http(s) URL; refuses sites outside the allowed set (403 `origin_not_allowed`, and the user gets a one-click **Allow** that opens the page) and local/private-network hosts. Waits for load by default. |
| `POST /scroll` | Scroll into view by selector, or to absolute/relative pixels. |
| `POST /get_text` | `innerText` of selector (or body), truncated. |
| `POST /get_html` | `outerHTML` of selector. |
| `POST /screenshot` | PNG/JPEG data-URL of the visible viewport. Refused (409) unless the connected tab is the selected tab of its window. |
| `POST /save_site_profile` | Save tools for a host on this computer as **pending**; they load only after the user clicks Keep in the popup. |
| `POST /registry_search` | Search the shared registry (hosts, notes, tool names/descriptions); compact hits. |
| `POST /registry_get` | A site's approved registry profile: notes + tool list (code only with `include_code: true`). Defaults to the tab's host. |
| `POST /registry_submit` | Send `{ host, notes, tools }` to the registry as a submission (validated locally first); pending maintainer review. |

**Talking in the tab.** Every tool also takes `note`, a short sentence on what the step is for, and `by`, the agent's name: the bar shows them ("Claude: Filling in the address"), also beside an Allow request, and the activity log keeps them. They are always shown as the AI's words, as plain text, and the tool itself never gets them (a site tool with its own `note` or `by` keeps it). A name belongs to its one note, since several agents can work in a tab. The bar has room for a short line; the popup's Messages page has the whole text. A `/say` stays in the bar until the AI's next call; other notes go 30 s after the last one.

The person can answer in the bar (options) or type in the popup (**Reply** opens it: a page can listen to its own keyboard). A question is a task of the session, so it stays open while the connection is down and when the worker restarts. What they write without being asked goes to the relay (`session.say()`), which gives it to every agent on the tab: with the replies to its calls, as `person_says`, or by `/read`. Written while the connection is down, it is sent once it is back. The popup shows what they sent last, in full, and whether an agent has read it (`onHeard`); its **Messages** page holds the tab's conversation: what the agents say to them and to each other (with each agent's name), and their messages and answers (each answer naming its question), the newest 100, kept with the session. Two agents can be given the same link. The code is `lib/notes.js` and `lib/talk.js`.

**Pop out (Chrome).** Browsers slow down or pause a tab you can't see (timers, `requestAnimationFrame`, rendering). `/pop_out` moves the connected tab into its own small window at the bottom right of the one it was in (`width`, `height` to size it), without reloading. There it is its window's front tab, so the person switching tabs elsewhere doesn't pause it; the browser can still slow it if that whole window is hidden (covered by other windows, or minimized), so part of it has to stay in sight. The agent may do it on its own when the person is away. `{"back": true}` returns it to the window it came from. The popup has the same as a row: **Pop out** / **Put back**. Safari has no windows to move a tab into, so no `/pop_out` there.

**Notifications (Chrome).** `/notify` takes the same JSON as `/say`, is seen by the other agents too, and also shows a system notification, for when the person is away from the tab: clicking it brings the tab forward, and a question with two options gets them as buttons that answer it (with more, a click opens the tab to answer there). It is off until the person turns on "Let the AI send notifications" in Settings (an optional permission, asked for then); until then it answers 409 `notifications_off` and shows nothing. A question's notification goes when it is answered (anywhere), and all of a tab's when its session ends. Safari extensions have no notifications, so Safari has no `/notify`.

**Pages inside the page.** A game, a map or a payment form is often a frame from another address. `/page_info` lists the frames of at least 40×40 px: `{ frame, url, title, w, h, usable }`, or only the site for those it can't use. Safari lets an extension in site by site, so there a page from another site may be listed without a number, with a `reason`. The page tools (`/eval`, `/dom_query`, `/click`, `/fill`, `/set_files`, `/wait_for`, `/scroll`, `/get_text`, `/get_html`, `/page_info`) take `frame`, its number, to act in it. The site lock holds for each frame as for the tab, subdomains included: on another site the call gets 403 `origin_not_allowed`, and the bar and popup offer **Allow**, which adds the site and leaves the page as it is.

**Sealed secrets.** A secret on the page (a token, an API key) or one the AI types (a password) can cross between the tab and the AI's machine without entering the AI's context or passing the relay in plaintext ([protocol.md, Sealed secrets](../docs/protocol.md#sealed-secrets); the agents.md preamble gives the openssl commands).

- `/eval` with `"seal": true` and the AI's public key in the `x-as-seal-to` header: the code must return a string of at most 342 bytes, and the reply is `{ sealed }`, encrypted to that key. The header alone also seals (a forgotten flag never sends the value in plaintext); a `seal` that isn't a boolean is `400 bad_input`. No key or a bad one: `400 seal_required` / `seal_key_invalid`, checked before the code runs. A value that isn't a string: `400 seal_not_string`; too long: `400 seal_too_large` (naming the limit, not the length). If the code fails, only the error code comes back, not the page's message, which could quote the value. There is no extra prompt: the AI could already read the page with `/eval`, and this only keeps the value out of the chat.
- `/fill` with `{ selector, sealed }`: `sealed` is the text encrypted to the session's key (`GET <link>/_as_seal_key`, made by the SDK on first use and kept only in the background worker's memory: a worker restart makes a new key, and the AI fetches it again). The extension decrypts it and types it; the reply says `sealed: true` and has no `value_now`. A value that doesn't decrypt: `400 unseal_failed`. The field is marked `data-as-sealed`, and `/dom_query`, `/get_text` and `/get_html` show its value and text (and any password field's `value` attribute) as `[hidden]`, from a copy, without changing the page; a plain `/fill` unmarks it. `/eval` and `/screenshot` can still show it, and agents.md tells the AI not to read it back.
- The activity log, the popup's card included, records `[sealed]` for both, at every detail level, never the value or the ciphertext.
- It keeps secrets out of the chat and out of a relay that only passes traffic on; a relay that rewrites traffic could swap in its own keys. Anyone with the link can send a sealed value to `/fill` again, the same trust as the link itself.

**Site-specific tools** come from two places:

- **The registry** ([`registry/`](../registry), default `https://registry.agentsocket.dev`, configurable in the popup's Settings). On Connect the extension fetches `GET /v1/sites/<hostname>` and adds its tools and notes; if the site has none it uses the generic profile (`*`). Connect doesn't wait for it: the link shows at once with the built-in tools (and a kept local profile), and the profile is added on the same link (`tools.json`, agents.md, the popup's Tools line) when it arrives, usually within a second; until then agents.md says it is loading. A profile that arrives after Stop, or after the tab moved to another site (whose own profile is then loaded), is dropped. A resumed session keeps the answer it started with. If the registry doesn't answer within 3 s, the session keeps the built-in tools and the popup says the registry was unreachable. Hostnames that can't be in the registry (IPs, `localhost`, `.local`/`.lan`/`.internal` names) are never sent; those tabs get the generic profile. Starter profiles live in [`registry/seed/`](../registry/seed).
- **Local profiles** the AI saved with `/save_site_profile`. A session can only save for the sites it may act on (its allowed sites, or with "other sites" on, the tab's current site); any other host gets 403 `host_not_allowed`. A save is *pending*: the popup of a tab on that site shows "AI saved N tools for <host>", which tab it was saved from, **Keep** / **Discard** and a Review of the code. Only kept profiles load (stored in `chrome.storage.local` `kept_profiles[host]`, matched on `host:port` then hostname). A kept tool replaces a registry tool with the same method + path. Keeping (or deleting) a profile for the connected tab's host updates the live session through `session.updateTools()`, so the new tools show up in `tools.json` on the same URL. Profiles saved by older versions (`site_profiles`) are moved to pending on upgrade.

## The agent flow

1. User clicks the toolbar icon → popup opens.
2. User clicks **Connect this tab** (the button says "Connecting…" until the
   link shows) → Chrome asks once for site access
   (an optional permission, not granted at install) → background opens the
   WS, registers the tools (base + kept local profile), mints a paste link;
   the site's registry profile, fetched meanwhile, joins the same link when
   it arrives.
3. User copies the link, pastes into their AI chat. Copy puts a short prompt before it, "Access my browser tab through this link (curl or agentsocket.dev MCP)", so a chat that can't open the link still knows what to do; Settings changes the prompt (empty: the link alone).
4. AI fetches `/agents.md` and `/tools.json`, then calls tools as it works.

On a **new** site, the AI first checks `/registry_search` / `/registry_get`,
then calls `POST /eval` to explore (find selectors, test that interactions
work). When it finds something stable, it calls `POST /save_site_profile
{ host, tools: [...] }`; once the user clicks Keep, the tools appear in
`tools.json` on the same URL and on later connections to that host. To share
them, it calls `POST /registry_submit`, which queues them for review.

## Install (developer mode)

1. Visit `chrome://extensions/`.
2. Toggle **Developer mode** (top-right).
3. Click **Load unpacked** → select this directory.
4. (Optional) In the popup's **Settings**, set the relay base URL and the
   tool registry URL if you're self-hosting (defaults:
   `https://agentsocket.dev`, `https://registry.agentsocket.dev`).

`/eval` and site tools run through `chrome.userScripts` so they work on
CSP-strict sites. That needs **Allow User Scripts** turned on in the
extension's details page (Chrome 138+; Developer mode on Chrome 135–137); the
popup shows how when it's off.

## Packaging

`npm run ext:zip` rebuilds + re-vendors the SDK and writes
`chrome-extension/dist/agent-socket-extension.zip` (runtime files only).

## Tests

The E2E test launches Chromium under Xvfb with the extension loaded, runs a
tiny `wrangler dev` relay, serves a local test page plus a mock registry
(same JSON API as `registry/`, on the static server under `/registry`), and
verifies the tools by hitting the agent token URL exactly like an external AI
chat would. The page is opened as `http://e2e-site.test:<port>` (Chromium's
`--host-resolver-rules` maps it to 127.0.0.1) because the registry only knows
public-looking hostnames.

```bash
# Requires xvfb-run + chromium (sudo apt install xvfb chromium).
CHROMIUM_PATH=/usr/bin/chromium npm run ext:test
```

Coverage: connect/mint, meta endpoints, page info, eval (success/error/await),
DOM query, click/fill/submit, wait_for, scroll, text/html, dynamic lists,
screenshot (and its refusal when another tab is in front), navigate guard,
registry profile on Connect (added after the link, which doesn't wait for
it), generic fallback, connecting with the registry down, `/registry_search` / `/registry_get` / `/registry_submit`,
`/save_site_profile` → pending → Keep (tools live on the same URL) /
Discard / delete, kept tools loading on reconnect, legacy profile migration,
badge + pill on the bound tab only,
popup state, pill re-injection after reload, tab close and pill Stop ending
the session, the session timer (pill + popup, Change, Remove, expiry ending
the session; a hidden `test_session_ms` storage key sets a short deadline),
the site lock (`/navigate` refused, Allow on that request in the bar and the
popup opening the page, No, a tab sent elsewhere by `/eval` pausing
calls and the bar, Allow in the bar and the popup, removing a site, the
any-site toggle) and the tool swap to a second site's registry profile on the
same link (the page is also served as `e2e-other.test`), and connect being
refused without site access. `SHOT_DIR=<dir>` saves pill and popup screenshots. Puppeteer can't
click Chrome's permission prompt, so the tests load a copy of the extension
with site access granted at install (`test/ext-dir.mjs`).

`npm run ext:test:unit` (no chromium) drives the vendored SDK's reconnect path
(resume, then re-mint when the session is gone) against a mocked WebSocket,
checks the `/navigate` URL guard, tests profile validation, merging and
agents.md (`test/profiles.unit.mjs`, which also checks the built-in tool paths
match `registry/src/rules.ts`), and the timer arithmetic and origin check
(`test/limits.unit.mjs`). `npm run ext:test:reconnect` (chromium)
checks the same URL survives a relay-side WS drop and a service-worker stop
(with the timer, its alarm and the allowed sites kept),
and that a new URL is minted once the session is gone, with the link-changed
bar, badge and popup banner, cleared by Copy (popup or bar) or a tool call.
`SHOT_DIR=<dir>` saves screenshots of that state. `npm run ext:test:popup`
(chromium, xvfb) drives the real toolbar popup: Connect, two tabs, the
update from an older build, the "Connecting…" state (a proxy holds the
relay's WebSocket), and the registry profile arriving after the link (a
registry stub that answers late), including after Stop and after the tab
moved to another site. `SHOT_DIR=<dir>` saves a screenshot of each state.

## Architecture in one paragraph

`background.js` is an ES-module service worker. On `connect`, it imports
`@agent-socket/sdk` (vendored at `lib/sdk/`; see `lib/sdk/VENDORED.md`),
registers a toolset built from `lib/tools-base.js` + `lib/registry.js`
(universal) plus the site profile from the registry and the user's kept local
profile (`lib/profiles.js` merges them and writes agents.md), mints an agent token, and marks the tab (badge + `pill.js`
injected into the page's isolated world). Each tool's handler runs in the
service worker and forwards work into the page via
`chrome.scripting.executeScript({ world: "MAIN", ... })`, which has full
access to page globals. Tool input is parsed from the JSON body the relay
forwards; output is whatever the handler returns. The popup (`popup.html`)
is a thin client that exchanges `chrome.runtime.sendMessage` calls with the
SW. A `chrome.alarms` keepalive fires every 30s and calls `session.ping()`
to keep the WS warm against MV3 service-worker idle-kill. A dropped WS
resumes the same session, so the pasted URL keeps working. The live session
(tab, session id, resume secret, URL, timer deadline, allowed origins) is
kept in `chrome.storage.session`, so
a restarted service worker resumes it too; only if the relay has ended the
session does the extension mint a new URL, and the bar, badge and popup tell
the user the link changed (`linkChanged` in background.js).
