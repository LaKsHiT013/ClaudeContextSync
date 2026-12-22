# Chrome Web Store listing: copy and paste

Each section below matches a field in the Chrome Web Store Developer Dashboard.

---

## Store listing tab

**Name** (from the manifest)
ContextSync – Chat Continuity for claude.ai

**Summary** (from the manifest, 132 characters max)
Carry a project's context from one claude.ai chat to the next, with automatic summaries. Stored only in your browser.

**Category**
Productivity → Tools (or Workflow & Planning)

**Language**
English

**Description**

Long claude.ai chats get slow, eventually have to stop, and a new chat starts with no memory of what you were doing. ContextSync keeps your project going from one chat to the next.

HOW IT WORKS
• Link a chat to a thread (one thread per project).
• Every reply is saved automatically, on your own computer.
• When enough has changed, ContextSync asks Claude to update a short summary of the project. The request is added to a message you're already sending, so it never costs an extra message.
• When you start a new chat, pick the thread and click "Continue thread". The summary and recent messages are put in the message box for you to check and send.
• Go back to an older chat, and a banner offers to catch it up on what happened in the newer one.

FEATURES
• Automatic handoff summaries, timed by how much has changed
• Chat size meter, with a prompt to move on when a chat gets long
• Common API keys and passwords are hidden before saving
• Continue a thread in any new chat
• Catch-up for older chats
• Copy the context to paste anywhere
• Export any thread as a Markdown file
• Back up and restore all threads as JSON

PRIVACY
Everything stays in your browser. ContextSync has no server, no account, no analytics and no tracking. It only runs on claude.ai, and only reads chats you link to a thread. It never sends a message on its own: you always press Enter.

ContextSync is an independent project and is not affiliated with or endorsed by Anthropic. "Claude" is a trademark of Anthropic, PBC.

**Graphic assets**
- Store icon (128×128): `icons/icon-128.png`
- Screenshots (1280×800): `store/screenshots/*.png`

---

## Privacy tab

**Single purpose description**
ContextSync saves the text of claude.ai chats the user links to a project thread, so the user can carry that project's context and an automatic summary into a new claude.ai chat.

**Permission justification: storage**
Saves the user's threads (linked chat text, summaries) and settings in local extension storage on the user's device.

**Permission justification: unlimitedStorage**
Long chats add up. Without this, saving stops at about 10 MB and the user's newest messages would be lost. The data stays on the user's device.

**Permission justification: host permission (https://claude.ai/*)**
The extension works only on claude.ai. It reads the messages of chats the user links to a thread, and inserts context into the message box when the user asks it to.

**Remote code**
No, I am not using remote code. All code is included in the package.

**Data usage.** Tick **"Website content"**: the extension reads chat text on claude.ai. Leave everything else unticked.
Then tick all three statements:
- I do not sell or transfer user data to third parties, outside of the approved use cases
- I do not use or transfer user data for purposes that are unrelated to my item's single purpose
- I do not use or transfer user data to determine creditworthiness or for lending purposes

**Privacy policy URL**
Replace `YOUR-CONTACT-EMAIL` in `store/privacy-policy.html`, turn on GitHub Pages for the repo, and use:
https://lakshit013.github.io/ClaudeContextSync/store/privacy-policy.html

---

## Distribution tab

- Visibility: Public (or Unlisted, so that only people with the link can install it)
- Regions: All regions
