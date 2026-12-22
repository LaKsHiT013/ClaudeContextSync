# ContextSync – Chat Continuity for claude.ai

A browser extension that carries a project's context from one claude.ai chat to the
next. It saves your chats as you go, keeps an up-to-date summary written by Claude,
and lets you continue the project in any new chat with one click.

Everything stays in your browser. No server, no account, no tracking.

> An independent project. Not affiliated with or endorsed by Anthropic.
> "Claude" is a trademark of Anthropic, PBC.

![Every reply saved, summaries written for you](store/screenshots/screenshot-1-linked.png)

## Why

Long chats eventually have to stop, and a new chat starts with no memory of what you
were doing. The usual fix is to write handover notes by hand and paste them in.
ContextSync does that for you:

- **Saves every reply** of the chats you link to a project thread
- **Keeps a summary up to date** by asking Claude for one when enough has changed, inside
  a message you were already sending
- **Continues the thread in a new chat**: the summary and recent messages go into
  the message box for you to check and send
- **Catches up older chats** on what happened in newer ones

## Install

### From source (works now)

1. Download this repository: **Code → Download ZIP**, then unzip it. Or clone it:
   ```bash
   git clone https://github.com/LaKsHiT013/ClaudeContextSync.git
   ```
2. Open `chrome://extensions` and turn on **Developer mode** (top right).
3. Click **Load unpacked** and select the folder that contains `manifest.json`.
4. Reload any open claude.ai tabs.

Works in Chrome, Edge, Brave, Arc and other Chromium browsers.

### From the Chrome Web Store

_Coming soon._

## How to use it

| When | What to do |
| --- | --- |
| **Starting a project** | Open a claude.ai chat, click the ContextSync icon, type a project name and click **Start thread**. From then on, the chat is saved after every reply. |
| **While you work** | Nothing. The summary updates on its own when enough has changed. You can also click **Ask Claude for a handoff summary** at any time. |
| **Continuing in a new chat** | Open a new chat, click the icon, pick the thread and click **Continue thread**. Check the text in the message box and press Enter. The new chat joins the thread. |
| **When a chat gets long** | A banner offers **Continue in new chat**. It opens a new chat with the context already in the message box. |
| **Going back to an older chat** | A banner offers **Add catch-up** with everything that happened in the newer chat. Press Enter to send it. |
| **Using it elsewhere** | **Copy context** puts the context on your clipboard. **Export .md** saves the thread as a Markdown file. |

ContextSync never sends a message on its own. It only fills in the message box, or
adds a line to a message you are sending yourself.

![Continue a thread in any new chat](store/screenshots/screenshot-3-new.png)

### Chat size

The popup shows roughly how big the current chat is. Long chats use up your limit
faster, because Claude has to take the whole conversation into account for every
message. At 40k tokens (adjustable, or never) a banner suggests continuing in a new
chat, and asks for a fresh summary first if the recent messages would not fit.

The size is an estimate from the text of the messages. Attachments and Claude's
hidden thinking are not counted.

![Know when a chat gets too long](store/screenshots/screenshot-2-long.png)

### Automatic summary

A summary is due when enough new text has been written since the last one, so a few
short messages don't trigger it but one long answer can. Choose how often in the
popup: often, normally, rarely, or only near the limit. When one is due, pressing
Enter adds a short request to the end of your message. Claude answers as usual and
adds an updated summary at the end of its reply. ContextSync saves the summary and
leaves both the request and the summary out of the saved conversation.

This doesn't use an extra message, but those replies are a little longer. When
claude.ai shows its "close to the limit" warning, the summary is requested on your
next message even if it isn't due yet.

### Hidden secrets

Obvious API keys, access tokens, private keys and passwords are replaced with
`[hidden]` before a chat is saved, so they don't end up in new chats, exports or
backups. This works by recognizing common formats and can miss some. It doesn't
change the chat on claude.ai: if you pasted a real key there, replace that key.

### What goes into the context

- The latest summary, if there is one
- The messages written after it, up to about 24,000 characters. If they don't fit,
  the newest are kept and very long ones are trimmed in the middle

### Account label

If you use claude.ai with more than one account (for example personal and work),
type a label in **This account** at the top of the popup. Saved messages show which
account they came from.

![Older chats catch up](store/screenshots/screenshot-4-catchup.png)

## Privacy

- Runs only on `https://claude.ai/*`, and only reads chats you link to a thread.
- Stores data in your browser's local extension storage (`chrome.storage.local`).
- Makes no network requests of its own: no analytics, no tracking, no remote code.
- Removing the extension deletes everything it stored.

Full policy: [store/privacy-policy.html](store/privacy-policy.html).

## Limitations

- **Text only.** Attachments, images and artifacts are not saved.
- **Edited messages.** If you edit a message or retry a reply, the saved copy follows
  the version now on the page and drops the old one.
- **One browser profile.** Each Chrome profile has its own storage. To move threads
  between profiles or computers, use **Back up (.json)** and **Restore** (restoring
  merges, it doesn't overwrite).
- **claude.ai page changes can break it.** ContextSync reads the page, so when
  claude.ai changes its layout, message detection may stop until
  [`src/selectors.js`](src/selectors.js) is updated. See Troubleshooting.

## Troubleshooting

**The popup finds 0 replies from Claude (or 0 of your messages).** claude.ai has
probably changed its page layout. On the chat, open the console (`Cmd+Option+J` on
Mac, `Ctrl+Shift+J` on Windows), paste this and press Enter:

```js
[...document.querySelectorAll('[data-testid], [data-is-streaming], [class*="font-"]')]
  .map(e => `${e.tagName.toLowerCase()} testid=${e.dataset.testid || ''} streaming=${e.dataset.isStreaming || ''} class=${(e.className.baseVal ?? e.className).slice(0, 80)}`)
  .filter((v, i, a) => a.indexOf(v) === i).slice(0, 60).join('\n')
```

It prints only element names and attributes, not your chat text. Add whatever marks
a reply to `assistantMessage` (or a user message to `userMessage`) in
[`src/selectors.js`](src/selectors.js), then reload the extension. Please open an
issue with the output so everyone gets the fix.

**"Reload the claude.ai tab"** appears after installing or updating the extension.
Reload the tab once.

**A banner says "this chat is not being saved".** The save failed, and the banner gives
the reason. Click **Try again**. If your disk is full, free up space first.

**The summary request isn't added when I press Enter.** Check that the popup shows
the chat as linked, and how close the
next automatic summary is.

## Development

```
manifest.json            Manifest V3 (permissions: storage, unlimitedStorage, claude.ai only)
src/core.js              pure logic: threads, merging, prompts, Markdown export
src/background.js        the only writer of saved data, one change at a time
src/store.js             reads saved data, sends changes to background.js
src/selectors.js         claude.ai page selectors (update these when the layout changes)
src/content.js           runs on claude.ai: saving, inserting text, banner, summary hook
src/content.css          banner style
popup/                   toolbar popup
icons/                   extension icons
tests/core.test.js       tests for src/core.js
tests/page.html          tests of saving, on a fake claude.ai page
tools/test_page.sh       runs tests/page.html in headless Chrome
tools/build.sh           runs the core tests and builds the store zip in dist/
tools/make_icons.py      draws the icons (Python standard library only)
tools/make_screenshots.sh  renders the store screenshots with headless Chrome
store/                   store listing text, privacy policy, screenshots
```

There's no build step: edit the files, then click the reload icon on the extension
in `chrome://extensions` and reload the claude.ai tab.

Run the tests:

```bash
node tests/core.test.js
```

No Node on macOS? This runs the same tests:

```bash
cat src/core.js tests/core.test.js | osascript -l JavaScript -
```

Run the page tests (needs Chrome; set `CHROME` to its path if you're not on macOS):

```bash
bash tools/test_page.sh
```

### Releasing

1. Raise `version` in `manifest.json`.
2. Run the page tests, then build the zip (which runs the core tests first):
   ```bash
   bash tools/test_page.sh && bash tools/build.sh
   ```
3. Upload `dist/contextsync-<version>.zip` to the Chrome Web Store, and attach it to a
   GitHub Release so people can download it.

The listing text and privacy answers for the store are in
[store/listing.md](store/listing.md).

## Roadmap

- Desktop app that shares threads across browsers and profiles through a folder on
  disk (`src/core.js` has no browser dependencies, so the app can reuse it)
- Firefox support
