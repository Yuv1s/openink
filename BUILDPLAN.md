# BUILDPLAN: OpenInk, a free, open-source, fully local PDF editor and signer

SPEC_VERSION 1.0 (frozen 2026-12-17 after architecture review; decisions in DECISIONS.md)

**OpenInk** is the working name; change it freely. **Licence: MIT.**

**What it is:** drop in any PDF, drag signatures, initials, dates and text onto it, edit its pages, sign it, and download it. It's free, it runs entirely on your device, it works offline, and it never uploads anything. It does the same job as DocuSign, done more simply and better.

**v1 (this plan in full):** the editor and signing it yourself.
**v2 (specified in §11):** sending to other people, who sign and send it back.

This file is the spec. A person or an AI agent should be able to build v1 from it without asking. Anything it doesn't cover is a product decision, so stop and ask the owner.

### Clean-room rule
OpenInk does what DocuSign does, but nothing is taken from DocuSign: no code, name, logo, icons, colours, wording, illustrations, or screens traced from screenshots. Contributors must not decompile, scrape or reverse engineer DocuSign. Our design comes from §3, not from theirs. This keeps the MIT licence clean and the project out of legal trouble.

---

## 1. Decisions already made

| Topic | Decision |
|---|---|
| Scope of v1 | Editor + self-sign. Multi-party is v2. |
| Platform | Installable website (PWA): works offline on Windows, Mac, Linux, Android and iPhone. A desktop app may come later. |
| Storage | Local (IndexedDB). No account and no analytics. Nothing is uploaded, except a sealed copy when the person makes a signing link (Phase 8, D95). |
| Look | Calm and minimal (§3). |
| Placed signature | The signature with a small ID line under it (§5). |
| Certificates | **Bring your own certificate (BYOC).** Everyone gets a free certificate the app makes for them; anyone can import their own (§6, D33). |
| Licence | MIT. |
| Hosting | Static files on Cloudflare at `openinkapp.com`, and on GitHub Pages at the old address (D104). Hash routes, CSP in a meta tag (D1, D13). Anyone can self-host it or run it from any local static web server. |

---

## 2. Why it beats DocuSign (each one is a feature below)

1. **Instant.** Drop a PDF and it's open in under a second. No upload, no envelope, no account.
2. **Signature-line detection.** The app reads the PDF's text and finds lines like "Signature:", "Date:", "Initials" and "Name:". It offers one-click "Fill suggested spots".
3. **Initials on every page in one click**, with the same position on each page.
4. **A real editor, not just fields:** text, checkmarks, whiteout, images, highlight, page rotate/delete/reorder/insert, merging PDFs, and filling existing PDF forms.
5. **Phone-first.** Tap to place, pinch to zoom, and a big signature pad that rotates to landscape.
6. **Keyboard-fast on desktop:** shortcuts for every tool, plus a command palette (Ctrl/Cmd+K).
7. **Private by design.** Works offline, with a published proof that nothing leaves the device (§9).
8. **Free and open source.** Anyone can self-host it.

---

## 3. Design direction: calm and minimal

Run `high-end-visual-design` before writing any UI, and apply `baseline-ui` before calling it done.

- **The document is the hero.** The canvas takes most of the screen. Pages float on a soft off-white background (`#F7F7F5`-ish) with a subtle shadow. Interface chrome stays thin and quiet.
- **One accent colour** for the primary action and the selection state (ink blue, `#20398A`). Apricot, `#FFBE85`, marks one thing only: the field a signer fills in next (D105). Everything else uses neutral greys. Each signature type gets a gentle tint only while it's being edited.
- **Typography:** one clean sans for the UI (Inter or Geist, self-hosted, never from a CDN). Three handwriting fonts for typed signatures, all open-licensed and self-hosted.
- **Spacing:** generous, on a 4px grid. 8px radius on panels and 6px on controls. No heavy borders; use hairlines and space instead.
- **Motion:** short and physical, 150–220ms ease-out. Fields "settle" when dropped. Respect `prefers-reduced-motion`.
- **Dark mode:** follows the system setting. Pages stay white because they're paper.
- **Icons:** one open-licence set (Lucide), outline style, 20px.
- **Accessibility:** WCAG 2.1 AA contrast, every tool reachable by keyboard, visible focus rings, a screen-reader label on every placed item ("Signature, page 2, signed by Jane Doe"), and touch targets of at least 44px.
- **Empty states are friendly and short.** One sentence, one action.

---

## 4. Screens

Format: **route · what's on it · states · actions.** Every screen needs empty, loading, error and success states, works at 375px wide, and works offline.

### S1. Home · `/`
- A big centred drop zone: "Drop a PDF here", with "or choose a file" under it. It also accepts paste, the OS "Open with OpenInk" once installed, and the share target on phones.
- Below it: **Recent** documents as cards (thumbnail, title, "Signed" or "Draft", when last edited). Hover shows Open, Download, Delete.
- Footer line: "Your files never leave this device," linking to S6 About.
- Errors: not a PDF → "That isn't a PDF." Password-protected → ask for the password (decrypt locally; kept in memory only and asked again after a reload; the signed copy has no password, D7, D32). Already digitally signed → warn that changing it will break those signatures (D21). Too big or broken → a plain reason.
- A dropped file goes straight to S2, with no in-between step.

### S2. Editor · `/#/doc/:id` (the main screen; most of the work goes here)

**Layout, desktop:**
```
┌──────────────────────────────────────────────────────────────┐
│ ← Home   Contract.pdf ✎      Saved ✓        [Undo][Redo]  [Finish ▸] │  top bar
├────┬───────────────────────────────────────────────┬─────────┤
│ T  │                                               │ Props   │
│ O  │          page canvas (scrolls, zooms)         │ of the  │
│ O  │                                               │ selected│
│ L  │                                               │ item    │
│ S  │                                               │         │
├────┴───────────────────────────────────────────────┴─────────┤
│ page thumbnails strip (collapsible)              zoom − 100% + │
└──────────────────────────────────────────────────────────────┘
```

**Layout, phone:** the canvas fills the screen. A bottom toolbar holds Sign, Initials, Date, Text, ✓ and More. The properties panel becomes a bottom sheet, and page thumbnails become a swipe-up drawer.

**Tool rail, in this order:**
1. **Signature**: opens the signature picker (S3) the first time, then uses the default signature.
2. **Initials**
3. **Date**: today's date, with the format chosen in properties (17 Dec 2026, 12/17/2026, 2026-12-17, and so on).
4. **Name**, **Email**, **Company**, **Title**: pre-filled from your profile.
5. **Text**: free text box.
6. **Checkmark** ✓ and **Cross** ✗
7. **Whiteout**: a white rectangle that covers what's under it. Its properties say it doesn't delete what's underneath (D15).
8. **Image**: logo or stamp (PNG/JPG).
9. **Highlight** and **Draw** (freehand pen).
10. **Suggested spots** ✨: runs signature-line detection (§2) and shows ghost fields to accept one by one or all at once.

**Placing items: every way must work:**
- **Drag** from the tool rail onto the page. A ghost preview follows the cursor at true size.
- **Click a tool, then click the page** (desktop), or **tap a tool, then tap the page** (phone).
- **Keyboard:** each tool has a letter shortcut (S, I, D, T, X…). Pressing the letter places the item at the centre of the view; arrow keys then move it.
- **Alt/Option-drag** an item to duplicate it. **Ctrl/Cmd+D** duplicates in place.
- **Initials on every page:** a button in initials' properties places the same initials at the same spot on every page (same distance from the nearest corner, D10).

**Moving and sizing:**
- Drag to move. Corner handles resize; signatures and initials keep their aspect ratio by default, and holding Shift frees it.
- **Smart guides:** snap to page margins, the page centre, other items' edges and centres, and to detected text baselines and underscore lines. Pink hairline guides appear while dragging. Holding Alt turns snapping off.
- Arrow keys nudge by 1pt, Shift+arrow by 10pt.
- Multi-select with Shift-click or drag a marquee; then move, align (left/centre/right/top), or delete together.
- Delete/Backspace removes the selection. Right-click (long-press on phone) opens: duplicate, bring forward, send back, lock, delete.
- Text can be edited in place by double-clicking. Font size auto-fits the box unless set by hand.

**Properties panel (selected item):** its content (which signature, date format, text), font and size and colour (text only; signatures default to dark ink with blue and black options), the ID line on or off for signatures, lock, and delete.

**Page tools:** in the thumbnail strip, drag to reorder. Hover a page to rotate, delete or insert a blank page after it. A "+ Add PDF" button merges another file at the end or after the selected page.

**Existing PDF forms:** if the PDF has text, checkbox, radio or dropdown fields, they're live inputs on the canvas. Tab moves through them. XFA forms get a warning (D20).

**Saving:** autosave to IndexedDB on every change; the top bar shows "Saved ✓". Undo/redo has 100 steps and survives a page reload. A second tab opens the same document read-only (D12).

**Finish ▸** opens S4.

### S3. Signature picker (modal; a bottom sheet on phone)
- Tabs: **Draw** | **Type** | **Upload**.
  - **Draw:** a large pad with a baseline guide, a smooth pressure-like line (`signature_pad`), ink colour (black or blue), Clear, and Undo stroke. On phones, offer "rotate for more room".
  - **Type:** your name in 3 handwriting fonts, shown side by side; pick one.
  - **Upload:** a photo or scan of your signature. The app removes the background (threshold plus trimming, done locally) and shows a before/after.
- "Save to my signatures" is on by default. You can keep up to 5 signatures and 5 sets of initials and choose a default.
- The same picker handles initials, pre-filled with your initials.

### S4. Finish (modal)
- Summary: "3 signatures, 2 initials, 1 date on 4 pages." Pages with nothing on them are listed in case something was missed. Fields the detector suggested but you didn't fill show a gentle warning.
- Options:
  - **Seal with a digital signature** (on by default): adds a PDF digital signature (an approval signature, D18) so any later change is detected. Explained in one line, with a "Learn more" link.
  - **Flatten** (on by default): makes everything permanent page content. When off, text-like items become form fields that stay editable in other apps, and the digital signature then flags any change made to them (D15).
- Warnings: the profile name differs from the certificate name (D19); active content was removed (D16); the original had a password (D7). Attached files in the source are listed under "Keep attached files", off by default (D34).
  - **"Signed at"** (optional): a location typed by you, for example "Mumbai, India", recorded in the signature.
- The consent line reads: "By finishing, you agree this is your legal electronic signature."
- **Finish and download** saves the signed PDF (`<title> - signed.pdf`), marks the document "Signed" in Recent, and keeps the unsigned version too.
- **Share…** opens the system share sheet (Web Share API) with the file.

### S5. Verify a PDF · `/#/verify`
- Drop any PDF. A **signature panel** lists every digital signature: who signed, when, where (if given), and its status:
  - **Valid, unchanged** (green)
  - **Changed after signing** (red)
  - **Invalid signature** (red): the content matches but the signature doesn't verify (D29)
  - **Couldn't check** (grey): an unsupported or corrupted file. Never shown as valid or invalid.
- Identity is "self-declared" unless it chains to a trusted anchor, and v1 ships none: another issuer reads "issued by X, not checked by OpenInk". Time and location read "claimed by the signer"; revocation reads "not checked (offline)" (D8, D9).
- Works on PDFs from other tools too.

### S6. Settings and About · `/#/settings`
- **Profile:** name, initials, email, company, title (used to pre-fill fields).
- **My signatures:** list, set default, delete, add new (S3).
- **Certificate (BYOC, §6):** shows the current certificate (self-made or imported), its name and fingerprint. Buttons: "Import certificate (.p12/.pfx)", "Back up my certificate" (password-protected file), "Make a new one".
- **Defaults:** date format, ink colour, signature ID line on/off, flatten on/off, snap on/off.
- **Data:** "Back up everything" (one encrypted file), "Restore", "Delete all data on this device".
- **About:** MIT licence, source link, version, the local-proof report (§9), and how to self-host or run it offline.

### First run (one-time overlay on S1, skippable)
Three short cards: "Drop a PDF" → "Drag in your signature" → "Finish and download". On the first click of Signature, the app asks for your name so it can pre-fill. Nothing is required up front.

---

## 5. The placed signature (ID line)

```
      𝒥𝒶𝓃𝑒 𝒟𝑜𝑒            ← drawn or typed ink
 ─────────────────────
 Signed by Jane Doe · 17 Dec 2026 · ID 3F9A-C21B
```
- The ID is the first 8 hex characters of the document's signing-session ID, which the digital signature also holds, so a printed copy can be matched to the digital file.
- The line uses 6–7pt grey sans. It can be turned off per item or by default in settings.
- Initials have no ID line, just the ink.

---

## 6. Certificates: Bring Your Own Certificate (BYOC)

- **Default, free:** on first Finish, the app makes a key pair with WebCrypto and a self-signed certificate with your name and email. Signing with it takes one click and no passphrase; whoever uses this browser profile can sign with it, and About says so (D3, D6). Signatures detect any change to the document. Acrobat shows "identity unknown" because no authority checked who you are, and our Verify screen says "self-declared".
- **Bring your own:** import a `.p12`/`.pfx` file. It might be from a company on Adobe's trusted list, an organisation's internal authority, or a national eID that comes as a file. Acrobat shows a verified name only if the certificate chains to an authority that Acrobat trusts (D33). The app stores the key locally, encrypted with a passphrase you choose, and asks for it once per session (D6, D17).
- **Not in v1:** USB hardware tokens and cloud signing services. Browsers can't reach them; a desktop app could later.
- The app never sells, recommends or requires a paid certificate.

---

## 7. Tech stack

| Layer | Choice |
|---|---|
| App | Vite + React + TypeScript, installable PWA via `vite-plugin-pwa`, update on prompt (D14) |
| State | Zustand, with an undo/redo history of document operations |
| PDF render | `pdfjs-dist` 6, parsing and drawing in its own workers, its scripting sandbox never loaded (D38-D42); canvas per page, virtualised so 300-page PDFs stay smooth |
| Overlay editing | Absolutely positioned React layer over each page, with coordinates stored in PDF points (not screen pixels) so zoom never shifts anything |
| Drag and drop | `@dnd-kit/core` (accessible, touch and keyboard support) |
| PDF write | `@cantoo/pdf-lib` (maintained fork of `pdf-lib`, D4): stamp items, flatten, page operations, merge, fill forms, decrypt |
| Digital signature | `pkijs` + `asn1js` for CMS/PAdES, written as an incremental update after the base save (D5). Must validate in `pdfsig` and Acrobat (Phase 0 spike). |
| Signature pad | `signature_pad` |
| Storage | IndexedDB via `idb` (no OPFS, D12); backup format D36 |
| UI kit | Tailwind + shadcn/ui (Radix), Lucide icons, self-hosted fonts |
| Tests | Vitest (logic), Playwright (flows, incl. mobile viewport and touch), `pdfsig` + `qpdf` in CI for output checks |

**Security policy:** a strict Content-Security-Policy in a meta tag (D13, D30), a service worker that serves only its own precached files, no third-party scripts, fonts, analytics or trackers, and the app refuses to render inside a frame.

---

## 8. Local data model (IndexedDB)

```
profile      name, email, company, title, dateFormat, then ink, idLine, flatten and snap as slices need them (D52, D53)
signatures   id, kind [signature|initials], source [draw|type|upload], ink, png (file), width, height (points), isDefault, createdAt      (D52)
certificate  kind [self|imported], certDer, chainDer[], signingKey (non-extractable CryptoKey, self only), deviceKey (non-extractable AES-GCM CryptoKey),
             encryptedPkcs8 {salt?, nonce, ciphertext} (device-key or passphrase, D6), fingerprint
sources      id, documentId, bytes (file, never modified), name, pageCount      (the original and each merged file)
documents    id, title, revision (integer, +1 per committed change), pages[] (see below), items[], formValues{},
             signed? {revision, sessionId, pdf? (true: it is in files), certFingerprint, createdAt}, createdAt, updatedAt
history      documentId, undo[], redo[] (commands, capped at 100), committed with the document in one transaction
pictures     id, documentId, png (file, never modified)      (the document's own copy of each signature placed in it, D51)
requests     see §11
files        [signed, documentId] or [request, requestId]: the PDFs of signed copies and requests      (D88)
blobs        the records from before version 8 whose files are still to be moved      (D88)
```
A **file** is `{ bytes, type }`, never a `Blob` (D88). A **page** is `{ pageId, sourceId, sourceIndex, rotation }`, in display order. An **item** is `{ id, type, pageId, x, y, w, h, rotation, props, locked }`, with the rectangle in PDF points in the page's unrotated CropBox space, origin top-left (D10). A document shows "Signed" when `signed.revision` equals `revision`. The sources are never changed: the signed file is built fresh from sources + pages + items + form values at Finish. That makes undo and re-export safe.

---

## 9. Security and privacy rules

- **Nothing leaves the device, unless the person sends it.** Only `send.html` and `courier.html` can, and only as Phases 7 and 8 say (D90, D97). For everything else this is enforced by the CSP and checked in CI: Playwright records network requests during a full drop → edit → sign → download flow and fails on any method other than GET, any query string, or any path not in the build's asset list (D13).
- **Prove it with rea.** In Phase 5, run [morluto/rea](https://github.com/morluto/rea) against the built app, observing runtime and network while signing. Confirm no document bytes, names, signatures or keys go anywhere. Publish the result as `docs/local-proof.md`, linked from About. (Setup from a folder outside the project: `npx rea-agents setup`.) Use rea only on OpenInk itself, never on DocuSign (clean-room rule).
- **Every PDF is untrusted.** Never run PDF JavaScript, and strip active content from what we export (D16). Cap size (100 MB), pages (1,000), image size, canvas area and parse time (D25). Parse in a worker so a hostile file can't freeze the tab. Show the PDF's own text (title, form values) as text, never as HTML.
- **Images users upload** are decoded through a canvas and re-encoded, which strips metadata such as GPS from photos.
- **Keys:** as D6: a non-extractable signing copy; stored key material encrypted (device key, or the user's passphrase with PBKDF2-SHA-256 600k + AES-256-GCM). Never logged.
- **Verification is strict, per signature (D8):** two ordered ranges from byte 0 whose only gap is that signature's `/Contents`; the revision it covers parsed on its own; changes after it reported; anything the verifier doesn't understand is "couldn't check".
- **Supply chain:** lockfile, short dependency list, reviewed updates, reproducible builds.

---

## 10. Build phases (v1)

Each phase ends with its tests passing and a commit. Don't start the next phase until the current one passes its checks.

**Phase 0: Setup and the risky spike**
- `git init`, MIT `LICENSE`, Vite + React + TS, PWA, Tailwind, shadcn, CI (lint, typecheck, test), deploy to a static host.
- Spike 1: stamp an image with `@cantoo/pdf-lib`, then add a PAdES signature in the browser with `pkijs` as D5 describes, on the D5 inputs. It must validate in `pdfsig` and Acrobat Reader. Also prove password decryption (RC4-128, AES-128, AES-256 fixtures) (D4).
- Spike 2: render a 300-page PDF smoothly on a mid-range phone.
- Done when: both spikes pass. Spike 1 is a hard gate: if signing fails, stop and get the owner's approval for another design (D27). Only decryption may fall back, to rejecting encrypted PDFs (D4).

**Phase 1: Open and view**
- S1 home with drop zone and Recent, the PDF viewer (worker, virtualised, zoom, thumbnails), local storage, offline.
- Done when: drop a PDF, close the browser, go offline, reopen, and it's there (with persistent storage granted; when refused, the app says so and offers backup, D12).

**Phase 2: Place and sign (the heart of v1)**
- Slices, each usable on its own (D51). **2a:** draw a signature, click or tap to place it, move it by dragging or with the arrow keys, delete, undo/redo, autosave, one tab at a time. **2b:** S3 in full: type and upload, saved signatures and initials with a default, the name asked once. **2c:** resize, the properties panel (ink, ID line, delete), date and profile fields. **2d:** drag from the rail with a ghost, letter shortcuts, duplicate, multi-select, align, the context menu, lock. **2e:** smart guides, initials on every page, then the timed test and the phase's audit.
- Tool rail, drag/click/tap/keyboard placement, move and resize, smart guides, multi-select, undo/redo, properties panel, S3 signature picker (draw/type/upload), initials on every page, date and profile fields, autosave.
- Done when: a first-time user places a signature, initials and date on a 3-page PDF in under 30 seconds on desktop and under 60 on a phone. Test with 3 people and time it.

**Phase 3: Finish and export**
- S4: flatten, the ID line, digital signature with the self-made certificate, download, share sheet. S5 verify.
- Done when: the output opens correctly in Acrobat, Chrome, Edge, macOS Preview and Android; the signature validates in `pdfsig`; every file in the adversarial corpus gets its expected status from OpenInk and `pdfsig`, and the verifier fuzz run finds no false "Valid" (D8).

**Phase 4: The "better" features**
- Slices, each usable on its own (D64). **4a:** text, checkmark and cross. **4b:** suggested spots, with the ten sample contracts. **4c:** whiteout, highlight, image and draw. **4d:** page tools and merge. **4e:** filling existing forms. **4f:** Settings and About, with the profile, defaults, signatures and certificate (BYOC). **4g:** backup and restore, the command palette and the first-run cards, then the phase's audit. Dark mode is already in.
- Signature-line detection and suggested spots, the full editor tools (text, check/cross, whiteout, image, highlight, draw), page tools and merge, filling existing forms, command palette, BYOC import, backup and restore, first-run cards, dark mode.
- Done when: suggested spots find the signature lines in 8 of 10 sample contracts (keep the samples in `test/fixtures`, open-licensed or written by us).

**Phase 5: Prove it and launch**
- The rea local-proof run (§9), an independent security review (hostile PDFs, verifier bypasses such as incremental-update "shadow attacks", key storage), a fuzz test of the verifier, an accessibility audit (axe + keyboard-only + screen-reader pass), the README with screenshots, a contributing guide, help pages, and a "not legal advice" note.
- Owner acceptance test: sign a real NDA on a phone and on a laptop, then open both in Acrobat.

### v1 definition of done
- Drop any PDF, add a signature, initials, date and text by drag and drop, and download it. Offline, on phone and desktop, with nothing sent anywhere (CI test and rea report).
- Signed output opens everywhere and the digital signature validates. Tampering is detected.
- Three first-time users finish without help in the times above.
- Accessibility audit passes at AA.
- A hostile PDF can't run code or freeze the app.

---

## 11. v2: signing with other people

The PDF is the envelope: no server and no account, and the file carries everything. This replaces the v2 outline. It was frozen on 2026-12-28 (D76 to D80). Phase 8 adds a link server that carries the same file, sealed (D95); everything here about the file still holds.

### What it does
- **Prepare.** From an open document, "Ask others to sign" lists the people (name, email, a colour) in the order they sign, up to 10. The person then places fields for each: signature, initials, date, name, text, checkbox. A field belongs to one person and is required, or optional for text and checkboxes. "I sign too" puts the sender first.
- **Send.** The message has the title, who it is from, what to do, a link to OpenInk, and the request's check code. On a device that can share files, the share sheet gets the PDF and the message. Everywhere else the PDF is saved, and a draft opens in the person's own mail app with the address, subject and message. The screen says in plain words that the file has to be attached, as no web page can do that.
- **Sign.** Opening such a PDF says whose turn it is ("This is Bob's turn. Continue as Bob?"), who the file says sent it, and its check code. It shows that person's fields, with a "Next field" bar, and lets them change nothing else. Fields that somebody else has still to fill in are shown as boxes with their name. Finishing needs every required field and the same consent wording as v1. Then "Send it on" goes to the next person, or back to the sender after the last.
- **Decline.** Opens a message to the sender with an optional reason. The file doesn't change.
- **Follow.** Home shows "Waiting for Bob · 1 of 2 signed" on what was sent. Opening the returned file updates it. A returned file that isn't the one that was sent, continued, is refused with the reason.
- **Verify.** Says for each person whether they signed, when they say they did, and whether anything changed that wasn't theirs to change.
- **Templates.** A prepared document can be kept with roles ("Client") in place of people, and used again.

### What it can't do, said plainly in Help and where it matters
- No automatic reminders, and no way to know that somebody opened it. "Remind" opens another draft.
- People sign one after another. Two copies signed at the same time can't be made one, as a signature covers the bytes before it.
- Whoever can change the email on its way can change the file and the message alike. The check code (the first 60 bits of the SHA-256 of the file as it was sent, as 12 letters and digits) lets two people compare what they have, over the phone for example. The signer signs what they are shown, and the sender's OpenInk refuses anything that didn't grow from the file they sent.
- Nobody's identity is checked. Whoever holds the file can sign as the person it names, as with any emailed PDF.
- Everyone who gets the file can see the names and email addresses in it.

### How the file is made
- **Base.** The document is finished as in v1. Then its own form goes entirely, filled in or not (what it looks like stays on the page), and a new form is made that holds only OpenInk's fields. The manifest, every person's fields and one signature field for each person go in before the last full save. `SigFlags` is set there too. Nothing is fully rewritten after it (D21).
- **Manifest.** One stream of JSON, of at most 256 KB, that the document's catalog names under `/OpenInkRequest`: `{ version: 1, id, title, createdAt, sender, people: [{ id, name, email }], fields: [{ id, personId, type, page, rect, rotation, required }] }`. `id` is 16 random bytes, new for every request, one made from a template included. The order of `people` is the signing order. A strict parser refuses unknown versions, unknown or repeated keys, repeated ids, over 10 people, over 100 fields for one person, and text over 200 characters.
- **Fields.** Text fields for signature, initials, date, name and text, with a value that can be read aloud and a picture of it, as D15 has them; checkboxes for checkboxes. **Every field is opaque from the start:** a white box with a thin edge while it waits, and the person's picture on the same white once it is filled in. So what lies under a field is never shown to anybody, before or after, and a later person can neither cover what an earlier one saw nor uncover what they didn't. The sender sees the same boxes while placing them. Fields lie wholly on the visible page. Names are flat, with no dots: `openink_<person>_<field>` and `openink_<person>_seal`. No two fields overlap.
- **A turn.** One incremental update holds one person's values and pictures and their digital signature. OpenInk writes it as text itself, in one exact form (version 1): a fixed order of objects, a classic index, and a trailer that differs from the one before only in `Size` and `Prev`. It writes that person's field objects again, with only `V`, `AS` and `AP` changed (they are read-only from the start, so no other program fills them in), their signature field with `V` set, and new objects for the pictures and the signature. It doesn't write the document's catalog, form or pages. pdf-lib takes no part in it.
- **What a turn says.** The signature dictionary has a private key `/OpenInkTurn`: the version, the request's id, the person's id, the time they say it was, and the whole consent wording they agreed to (at most 4 KB). That is the audit trail: append-only, and each part covered by its own signature. There is no separate log. The signature covers every byte before it, so a turn can't be moved to another request or another copy.
- **Limits.** A turn is at most 16 MB, and a picture at most 4 million pixels, 16 million for all of a turn's pictures together (D81), unpacked with a limit that is known before unpacking. Typed text is at most 200 characters for a name, 2,000 for text, with control and direction characters taken out.
- **The request's layer** is the form, the fields, the signature fields, their waiting looks and the manifest's stream. OpenInk writes all of it from the manifest alone, in one exact form.

### How a file is judged
- **The base** is accepted only when all of this holds. It is one save whose objects fill the file: each is in the index once, with nothing between them, so no two readers can find different copies (D58). It has nothing in it that a finished copy leaves out, the manifest apart. The request's layer is what OpenInk makes from the manifest: the same keys with the same values and **no others**, so there is no first value, action, calculation, layer, look or flag that OpenInk didn't put there. Each field is one object that is field and place in one, is in the form's list once and on one page's list once, and is referred to from nowhere else in the file. Fields come last on their page's list, so nothing is drawn over them.
- **A turn** is accepted only when OpenInk can make it again: it reads a few plain things out of the update, writes the update anew from the state before it and those, and gets **exactly the same bytes**. The plain things are the only ones that it takes from the file: text as characters, ticks as yes or no, the time as a date, a picture as its width, height and two packed runs of bytes that must unpack to exactly that many pixels with nothing left over, and the signature as CMS bytes. Every key, name, reference, dictionary and drawing command comes from OpenInk. So there is no list of allowed changes to get around. Another index, trailer, object, copy or stray byte is a difference, and a difference is "Changed by someone it wasn't for" or "Couldn't check", never "signed". Then the signature is checked over every byte but its own, the person must be the next one in order, and every required field must have a value.
- **The same bytes** are judged and signed, and the screen shows a copy made from them (D82). They are judged when the file opens, and the finished turn is judged again before anybody gets it.
- **Any other PDF** is judged by `verifyPdf` as in v1. A file that has a manifest but fails here is shown that way, with a notice.
- **By whoever sent it,** the returned file must also start with the bytes that OpenInk last accepted for that request.
- **What it can't tell:** a signer who alters OpenInk can sign a picture that says something other than its readable value. Both are theirs, and Verify shows the value beside the page.
- **Text from the file** (names, title, emails) is shown as text, cut to length, with control and direction characters removed. An address goes into a draft only if it is one plain address, and everything put in a `mailto:` is encoded.

### What is kept
IndexedDB version 8 adds `requests`: the id, the document, the people, the digest of the exact bytes last accepted (which are in `files`, D88), whose turn it is, and when it was sent on. A returned file is taken in one transaction that first checks the digest is still the one it was judged against, so two tabs can't overwrite each other. The same file again changes nothing. A file that grew from an earlier state in another way is a second copy: OpenInk says so, and keeps the one it had. Backups include requests, and restoring one never replaces a request that is further along. Deleting the document deletes them.

### Slices
**Phase 6: Signing with other people.** Each slice leaves the app working, and nothing is shown to people before 6d.
- **6a: prove the file.** The base and two turns, for two people with every kind of field, in the form above. Done when `pdfsig` finds both signatures valid and qpdf finds nothing wrong (in CI), pdf.js, Chrome and Edge show it right, and Acrobat calls both signatures valid and doesn't call Ann's turn changed by Bob's. Also tried here: `/Lock` with FieldMDP on each person's own fields, which goes in only if Acrobat needs it. If Acrobat objects, the kinds of field change before anything else is built.
- **6b: manifest, base and turns.** In the worker. Done when requests for 1, 2 and 10 people work on turned, cropped and scaled pages; a test that doesn't use the writer checks that a turn leaves every earlier byte alone and which objects it writes; StrictPdf, pdf.js and pdf-lib read the same values from the result; each limit is tested just under and just over; and hostile manifests are refused.
- **6c: judging.** Done when, from a file known to be good, each change in a written table of forbidden changes (kept with the tests, one row for each, each made alone) gives an answer that isn't "signed": another person's field, a moved field, a swapped picture, a replaced page, another `Root`, a redirected index, a second copy that the index doesn't name, a freed object, a field shared by two pages or people, a hidden layer, an added action, first value or key on a waiting field, something drawn over a field, hide and replace, a skipped person, a repeated turn, a turn from another request, a base changed after sending, and pictures that unpack too large. Then 20,000 changes from a fixed seed (a byte changed, added or removed, spread over every kind of object, the indexes and the trailers) are made to good files, and none of the results is called signed.
- **6d: prepare and send.** People, assigning fields, and the send screen. Done when a request can be made and sent by touch, mouse and keyboard at 375px and on a laptop.
- **6e: sign and send on.** The signer's view, "Next field", finish, send on, decline. Done when, at 375px and with no signature saved, signing three fields from the opened file takes at most 12 taps besides drawing and typing, by a test that counts them. Yuvi tries it once on a phone, with 60 seconds as the aim.
- **6f: follow.** Home, returned files, Verify (with the document as each person signed it), backup, Help. Done when "2 of 2 signed" shows only for a file that passes 6c and grew from the one accepted before, two tabs taking two files at once keep one and name the other, and an old backup doesn't undo a newer turn.
- **6g: templates and release.** Done when a request made from a template shares no id with another, an independent security audit has no open BLOCKER or HIGH, axe finds nothing on the new screens, the whole flow passes in Chromium, Firefox and WebKit, and a 100-page request with 10 turns is judged in under 5 seconds on the build machine.

**Phase 7: Sending from Gmail or Outlook** (D90 to D94). The person presses one button and the request goes out from their own address with the PDF attached. Saving, sharing and the written draft all stay.
- **What it does.** Where a request, a reminder, the next person's turn or a finished document is sent on, the dialog also offers "Send with Gmail" and "Send with Outlook", and names the address it goes to. The button opens a small window, where the person picks an account at Google or Microsoft. OpenInk then sends that one message and says so in both windows. Without a plain address for the next person the dialog says so, and offers the other ways.
- **The sending page.** `send.html` is a page of its own, with a policy of its own. It is the only page that can reach another address, and only `gmail.googleapis.com`, `graph.microsoft.com` and `login.microsoftonline.com`. It never opens a PDF: it carries one as bytes. The app, which does open them, still can't connect to anything but its own files. This keeps a mistake in the app, or in a library it uses, from sending anything by a request. It isn't a wall against hostile code running as OpenInk: both pages share one origin. The service worker lets a request through to those three addresses only when it comes from `send.html`, and keeps nothing of it. The page refuses to run in a frame, and lets go of the window that opened it.
- **The steps.** (1) As the button is pressed, the app fixes the message: the person, the words and the PDF's bytes. Nothing later changes it, and the result counts for that turn. It makes a random id, opens `send.html` with the service and the id, and answers for that id on a `BroadcastChannel`. (2) The page keeps the service, the id, a random `state` and, for Microsoft, a PKCE verifier in `sessionStorage`, and goes to the sign-in page. (3) Back again, it takes the answer out of the address bar first, then checks `state`, and clears what it kept, so a reload can't send twice. (4) It asks the app for the message and the PDF, which the app gives once for each id and to one loaded page, so a copied window can't send it too. It sends them, and tells the app how it went. Closing the dialog before the handover calls it off, and pressing a button again before it replaces the earlier window, as OpenInk can't see whether that one was closed. After the handover the buttons wait for a result.
- **What it asks for.** Google: `gmail.send`, which can send and can't read. Microsoft: `Mail.Send`, the same. No name, address or offline access. The token stays in that page's memory, OpenInk never stores it, and it never reaches the app. Google's comes in the address, so the browser's history may keep it for the hour it works, and the privacy page says so. Before either sign-in page is opened, `send.html` checks that the app is waiting for it, so another site's link can't ask anyone to sign in. Nothing about the document or the people is put in an address.
- **The message.** One recipient, a plain address. Everything in a header is encoded, so nothing in a title or a name can add a header or a recipient. A PDF up to 2.7 MB for Gmail (D94) and under 3 MB for Outlook, as more needs leave to read mail. Above that the dialog says so and offers the other ways.
- **How it went** is one of three. *Sent*: the service took it, which isn't proof that it arrived. *Not sent*: the service refused, or the person stopped before the message was handed over. *Can't tell*: the connection broke, the service failed, or the window was closed or said nothing after it was handed over, so OpenInk says to look in Sent before trying again. A message that takes ten minutes to go is stopped, and the app stops waiting a minute later, so a slow one can't still go out after a second try. From the handover until a result comes, the dialog says the same. A new request goes on Home at the handover, as saving the PDF puts it there, because from then on it may be out there and come back signed, even if the app's page is closed before a result. It stays there if the service then refuses it. When the message never gets handed over, it doesn't. Home says whose turn it is, never that an email arrived.
- **Client IDs** are public, made by Yuvi, and work only at OpenInk's own address. A copy hosted elsewhere, or a build without them, doesn't show the buttons.
- **7a: the page and the sending.** Done when, against stand-ins for both services in the built app, the exact request each one gets is checked (address, headers, the message as decoded, the PDF byte for byte), with the service worker in charge of both pages and without one; a wrong `state`, the window closed before and after the handover, a second press, a second load, a refusal, a broken connection and a hostile title or name each do what is said above; the app's own page is shown to be unable to reach the services; and the exposure scan holds each page to its own policy.
- **7b: the screens and the words.** The buttons, and every place that says files never leave the device. A privacy page. Done when it works by touch, mouse and keyboard at 375px and on a laptop, and axe finds nothing.
- **7c: for real.** First from Yuvi's own computer, with the client IDs only there: done when he has sent a request from a real Gmail and a real Outlook account, and it opened, had its right file name and matched its check code on arrival. He also tries it on a phone, in the browser and with OpenInk installed. The buttons go live for each service only after that, and for Gmail only once Google has approved OpenInk for `gmail.send`, or Yuvi decides to show its warning to people and accept its limit of 100. Then somebody who isn't one of the testers sends one.

**Phase 8: Signing from one link** (D95 to D102). The sender presses one button. The person who signs opens a link, lands on their fields, signs and presses Finish, and the signed copy comes back by itself. Nobody downloads, attaches or makes an account. The file is still the envelope and is judged exactly as above; the link server only carries it. Sending the PDF itself, with no server, stays.

*Words used here.* An **envelope** is what the link server holds for one link. A **part** is one sealed piece of it: part 0 is the PDF as it stood when the link was made, and each later part is the bytes that one turn added. The **reader** is anyone with the link. The **owner** is the device that made it.

- **The link** is `https://openinkapp.com/#/sign/<code>`, or the old address for one made there (D104). The code is 19 bytes in base64url, 26 characters: 16 random bytes (the secret), the day it ends (days since 1970, 2 bytes) and the version, 1. So the whole link fits on one line of a plain email and never ends in a character that mail programs cut off. A browser doesn't send what is after `#` to a server. HKDF-SHA-256 makes two things from the secret and the day, each under its own label: the **reader token** (32 bytes) and the **file key** (AES-256-GCM). The **owner token** is another 32 random bytes. It leaves the owner's device only to stop the link.
- **Sealing.** Each part is a version byte, a random 12-byte nonce and the AES-GCM ciphertext. The version and the part's number are bound into the seal, so the server can't change or cut a part, or pass it off as another number. It can hold back the newest ones, as any carrier can, and of two sealed for the same number it can show either: which one belongs to the file before it is for the signatures inside to say.
- **What the server is.** One Cloudflare Worker in `server/`, with two kinds of SQLite-backed Durable Object. An **Envelope** object holds one envelope. Its name, the **address**, is the SHA-256 of the end day and the reader token, so whoever has no token has nothing to ask about. One **Gate** object counts. Nothing else is stored, nothing is logged, and Cloudflare's own request logs for it are off. It has no accounts, no list of envelopes and no page.
- **What it answers.** Under `/v1`, with the end day and the reader token in `Authorization`. A day that has passed, or is more than 30 days ahead, is "not there" before any object is asked, so an ended link can never be used again by anyone, with nothing kept to remember it:
  - `POST /envelope` makes one, with part 0 as the body and the SHA-256 of the owner token in a header. Asked again with the same owner, it says it is made and changes nothing. With another owner, or once stopped, it gives 409.
  - `GET /envelope` gives the size of each part and when it ends. `GET /parts/<n>` gives one part.
  - `PUT /parts/<n>` adds one, only when `n` is the number of parts there are; otherwise 409, so of two people who sign at once one is told. When it doesn't fit in the envelope or the server any more, it says so with an answer of its own (413 or 507). Trying again won't change the first. The second passes as links end, so the app tries again later.
  - `DELETE /envelope` needs the owner token as well. The parts go at once, and a mark without content stays until the end day, so nothing new can be put behind the link. On an address with nothing there it leaves the same mark, counted as a link, so a link that is still being made is stopped too.
  - For reading and adding, unknown, ended, stopped and wrong token are one and the same 404. It carries OpenInk's own mark, and only an answer with that mark counts as "not there". Any other 404, a refusal without the mark, a full server and a broken connection all mean "couldn't reach it", and change nothing.
- **Writing.** The body's length must be given and within the limit before anything is read. The object takes one upload at a time. Objects can share one process of 128 MB, so all uploads in a process together may hold 60 MB, and those of one IPv4 address or IPv6 /48 half of that, counted before the buffer is made and freed on every way out. An upload that finds either taken gets 503 with OpenInk's mark, "busy", which says that nothing was written; the client waits and tries again, five times within about a minute, and then leaves it to the button and the next visit. A part is sent piece by piece, never held whole. The object reads into a buffer of the announced size and stops at the first byte over it, after 30 seconds without a byte, or once it took longer than 20 seconds plus one for each 50 KB that has arrived. Then it asks the Gate for the room, checks again that nothing was stopped, ended or added meanwhile, and in one step without a pause writes the pieces (1 MB each, as the runtime for tests refuses 4 MB) and the new count in one transaction. An upload that breaks off leaves nothing and frees the place for the next. One that an object refuses is read to its end and dropped, so that the sender hears why; OpenInk itself checks sizes and days before it sends anything. Asking about an address that isn't there only reads: an object that never wrote anything stops existing by itself, and one that did would use the free storage for good.
- **Limits,** all in sealed bytes. 25 MB for part 0, 16 MB for a turn, 40 MB and 11 parts for an envelope. A link ends at midnight UTC, 30 days after the day it was made, and nothing extends it. Per network and day: 20 new links and 100 MB, counted with the 64 KB below. A network is an IPv4 address or an IPv6 /64. The /48 around that, which one customer can have whole, is counted too: 100 links and 500 MB. They are kept only as keyed hashes with a random key that is thrown away with the counts at the end of the day (UTC). At most 20,000 are counted in a day, and one more hears that the server is full, not that its own share is used up. In all: new links stop at 4 GB, and turns at 4.5 GB, of the 5 GB the free plan has, so that a full server can still take signed copies back.
- **Counting.** Each part counts as its bytes plus 64 KB for what the database itself needs, which also caps how many links there can be. Measured in 8a: a link of one byte takes 16 KB, and a full one 184 KB on top of its 40 MB. The Gate keeps one sum for each end day, only ever adds to it, and drops it 3 days after that day. Nothing is given back earlier, not for a stopped link and not for a write that failed after the count, so no message between the two objects can be lost in a way that counts too little. The Envelope deletes itself by an alarm a few minutes after its end. Cloudflare can restore what was deleted for 30 days more (its point-in-time recovery, which can't be turned off as far as its docs say), still sealed. The next alarm, an hour later, is stored before each try, so a try that breaks the object can't lose it. Should deleting fail for more than 3 days, or storing that alarm fail along with all of Cloudflare's own retries, the plan's own limit stops new writes; nothing is charged and nothing ended can be read.
- **What the limits don't stop.** Anyone can use up what the free plan has for a day (100,000 requests, 100,000 rows written, 5 million read, 13,000 GB-seconds), and somebody with 40 IPv4 addresses or nine IPv6 /48s can fill the 4 GB in a day, or two addresses in about three weeks, as what they add stays until its links end, after which no new links can be made until those end or Yuvi clears the server. Somebody with two IPv4 addresses or /48s who keeps slow uploads open can keep others in the same process "busy", at 50 KB a second for each upload, and somebody with some twenty /48s can use up the networks counted in a day; both are no worse than using up the requests, and end when they stop or at midnight. Nothing is charged. When a day's allowance is gone, links stop working until midnight UTC, OpenInk says it can't reach the server, and the PDF can be sent as before. The limits belong to the whole Cloudflare account, so the account should hold nothing else that matters.
- **Who may call it.** Answers can be read by pages of `https://openinkapp.com` and the old `https://yuv1s.github.io` only (`http://localhost:4173` in a local run), by CORS with the exact origin that asked, and a request that names another origin is refused. That stops other sites, not scripts; the tokens and limits are what hold. Every answer has `no-store`, `nosniff` and a policy that lets nothing run, and parts are plain bytes to download.
- **Reports.** The server can't read what it holds. If somebody reports a link, its address (made from the link by a small script) goes on a list in the server's settings, and gets the same 404.

- **The courier page.** `courier.html` is a third page with its own policy, the only one that can reach the link server, and nothing else. The app opens it as a hidden frame when a link is made, opened or looked at. It works only when the window around it is OpenInk's own page, and it never opens a PDF. It has five actions: make, look, read, add, stop. It gets the link's secret and plain bytes and does all sealing and opening itself, so there is no way through it for a byte that isn't sealed. It talks to the app over a `MessageChannel` that the app hands it, and checks where that came from. As D90 says of `send.html`, this stops mistakes and not hostile code running as OpenInk. The app and `send.html` still can't reach the link server, and the service worker lets a request to it through only from `courier.html` and keeps nothing.
- **Making a link.** In the send dialog, "Make the link" makes the file as now and then the envelope. The link, with its owner token and the digest of the exact PDF it is for, is stored before anything is uploaded, so nothing can be on the server that this device can't stop. If the answer is lost, trying again sends the same PDF under the same link and owner, and the server says it is made. If the document has changed since, that link is stopped and a new one is made. Then the link goes out: "Send with Gmail" or Outlook, a written draft, the share sheet, or copied. None of these carries the PDF, so the 2.7 MB limit doesn't apply, and only the first two need anyone's sign-in. "Send the PDF instead" is always there, and is the only way for a file over 25 MB or when the server is full or can't be reached.
- **Opening a link.** The parts are read, none longer than the server announced or the limits allow, and joined, and the file goes the same way as one that was dropped on Home (judged, then followed or added), and the signer's screen opens on it. Only then does the document's own address take the place of the link in the address bar, so a reload before that, or after a failure, simply tries again. The welcome screen doesn't come in between. Opening changes nothing on the server, so a mail scanner that follows links does no harm. When it isn't the turn of the person the message went to, the screen says whose it is, as now. A file that isn't a good request isn't opened from a link at all: links carry requests and nothing else. If the server can't be reached, the screen says so and offers to try again. If the link isn't there any more, it says to ask the sender for a new one. A copy already on this device opens either way.
- **One link for everyone** in a request. It always gives the newest state, and after the last turn the finished copy, until it ends.
- **Finishing.** The button says "Finish and send back", and the consent wording stays. It goes back through the link that was opened last as the person finished, never another one, also when that one has ended. Nothing proves who made a link, as anybody with the unsigned PDF can make one, so the words say that it goes back through the link to whoever sent it, and never that the sender has it. The turn is judged and kept on the device first, as now, and then added. The screen says "Sent back" only after the server said it has it. If that fails, it says the signature is kept here and not sent yet, tries again by a button and whenever OpenInk opens, and offers to send the PDF. If the device couldn't keep it (its storage is full), it is sent all the same; if that fails too, the screen says that the signature is only in this window, warns before the window is closed, and asks the person to save the PDF. When the server says that it won't fit or that the link is gone, OpenInk stops trying and offers to send the PDF. On a 409 the parts are read and judged against this copy: the same turn means it had arrived; another one means that somebody signed first, and both are named.
- **After a turn,** if somebody is next, the signer is offered the ways to send them the link. The sender sees the turn too, and can send it from Home. Nothing sends an email by itself.
- **Following.** For each `live` link that isn't complete (never one that is `stopping`), OpenInk looks when Home opens and when its window comes to the front again, at most once a minute. New parts are read, judged, and taken only by the rule of D83. The device that made a link adds any turn the server lacks, grown from what is there, so a PDF that came back by email brings the link up to date. One that only opened it adds no more than its person agreed to for this very link, with "Finish and send back" or "Add it to the link": anybody with an earlier copy can make a link, and must not get later signatures because somebody opened it. A part that doesn't open or doesn't pass is never taken: the link is shown as broken, the last good state stays, and the sender can stop it and make a new one from there.
- **Stopping.** The owner can stop a link, and deleting the document does it too. The button first takes what was signed since the last look, and when it can't tell, it says so and offers "Stop anyway"; whoever closes the dialog before that is known hasn't stopped the link. Then the link is marked `stopping` here before the server is asked. Closing the dialog, or choosing the PDF, while a link is still being made calls it off the same way. The mark stays until the server confirms or the link ends, also when its document is gone, and OpenInk tries again whenever it opens. The question says until when the link may still work. "Delete everything" asks the server first, and names the links it couldn't stop and when they end. A new link can be made from the newest state at any time after one was stopped or ended.
- **What is kept.** IndexedDB version 9 adds `links`, a store of its own, so that a link never touches a turn: `{ address, requestId, endDay, code, reader, owner?, digest, first, sent, due?, state, at }`, by address. Taking a turn touches a link only to note, in the same transaction, that the turn is to go back through it. `reader` is the reader token, there from the start, as a transaction can't wait for a key to be derived. `first` is how many turns part 0 had, `sent` how many the server is known to have, and `due`, on a link that was opened, how many its person agreed to have in it. `at` is when the link was made or opened here, which tells which one was last. `state` goes one way only: `making`, `live`, `broken`, `stopping`, `ended`, and may skip some. Every change reads the record and writes it in one transaction, never lowers `sent` or `due` and never goes back a state, so a late answer can't bring a link back, and an answer for one link can't change another. Making a new link marks the request's earlier ones that this device owns as `stopping` in the same transaction. A link it only opened can't be stopped from here, so that one stays as it is, code and all. When a link is stopping, its record is `{ address, requestId, endDay, reader, owner, state }`: enough to stop it and to know when to give up, and not the code or the file key. Of one that has ended, `{ address, requestId, endDay, state }` is left. A turn is waiting to go when the request has more turns than `sent`, on an opened link counted up to `due`. A request has one link in use on a device, the one that is sent out: the one made here last, or without one the one opened last. Every live link is followed, whether it is in use or not. **Backups don't hold links,** and the backup dialog says so. On the same device a restore leaves the store alone, except that a link whose document is gone after it is stopped, as deleting the document does. On a new device the sender opens the link from their own sent message to follow it again, and can't stop it, so it lasts until its end.
- **Without a server** in the build (`VITE_LINK_SERVER`, an exact https origin), there is no `courier.html`, no link button, and `#/sign/` says that this copy of OpenInk can't open links.
- **Said plainly,** in the dialogs, Help and the privacy page: the file is locked before it leaves, and the server can't open it; whoever has the link can read the document and sign as the person whose turn it is, and that includes a mail provider; the server and Cloudflare see an internet address, the time and the size; the browser's history may keep the link; it ends after 30 days; nobody's identity is checked.

- **8a: the server.** `server/`, with tests against Cloudflare's own runtime on this machine and in CI, with no account. Done when every answer above is tested, each limit just under and just over; a broken-off, short, long or unannounced body leaves nothing; an upload that stalls is ended and the next one goes through; two adds at once give one 201 and one "busy", and one that comes after it with the old number gives 409; of three uploads of the largest size to three envelopes at once one is "busy", and gets through once another is done; stopping before, during and after making leaves nothing to read; an address whose day has passed can't be made again, also after its object was deleted; for every day the Gate still counts, the count is never below what is stored, with the Gate or the Envelope failing at each step between them; when deleting fails for longer than that, ended links still can't be read, a full database is told as full, and deleting goes on once it can; the smallest envelope, a mark and the fullest one take no more room than they are counted for; the kinds of "not there" are the same byte for byte; asking about addresses that don't exist stores nothing; an ended envelope is gone from storage; and a scan of what is stored finds no token, address or readable byte.
- **8b: the courier.** The page, sealing, the worker's rule, the policies and the exposure scan. Done when, in the built app with the real server run locally, a file goes up and comes back the same, byte for byte; the app and `send.html` are shown to be unable to reach the server, and the courier anything else; a frame inside another site does nothing; a changed, swapped or cut part is refused; and the bytes the server got hold none of the file's text.
- **8c: making and sending.** The dialog, the messages, Home, stopping, deleting, restoring. Done when a link can be made and sent by touch, mouse and keyboard at 375px and on a laptop, a lost answer, a deleted document and two tabs at once never leave an envelope this device can't stop, a late answer never changes a newer link, a link is still stopped after its document was deleted, the browser was started again or a backup without it was restored, all with the server away, a backup holds no link, and on a new device that opened an existing link and then made another, a signature that comes in through the first one is still taken.
- **8d: opening and signing.** Done when two people on two separate browser profiles sign a request from one link and the sender's Home says "2 of 2 signed" with no file handled by anyone; signing three fields from the opened link takes at most 10 taps besides drawing and typing; and each of these does what is said above: server away while opening, while finishing and while looking, a link that ended or was stopped, two people signing at once, a bad part, a turn that no longer fits, storage that is full with the server away, a reload at every step, and a private window.
- **8e: words, audit, release.** Every place that says OpenInk has no server or never uploads. Done when an independent security audit of the server, the courier and the flow has no open BLOCKER or HIGH, axe finds nothing on the new screens, and the flow passes in Chromium, Firefox and WebKit. Then Yuvi makes the Cloudflare account and says yes to putting the server there, the live answers and headers are checked, he sends himself a link and signs it on a phone, and it is released as 3.0.0.

### Left out until Yuvi decides
- **O4: a verified time.** The outline had an optional timestamp. A time server has to allow requests from web pages, and most are not known to, so it needs a server of ours or is dropped.

---

## 12. Legal notes

E-signatures are valid for NDAs and most contracts under the US ESIGN Act and UETA, EU/UK eIDAS ("simple electronic signature"), India's IT Act 2000, and the law in most other countries, when there's intent, consent, attribution and integrity. v1 covers intent and consent (the Finish wording), integrity (digital signature) and basic attribution (certificate name and ID line). Excluded: wills, court documents, some property deeds, and anything that requires wet ink locally. This section is internal guidance: shipped help copy uses neutral wording, with a "not legal advice" note, until a qualified person reviews it (O1).
