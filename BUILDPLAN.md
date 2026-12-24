# BUILDPLAN: OpenInk, a free, open-source, fully local PDF editor and signer

SPEC_VERSION 1.0 (frozen 2026-12-17 after architecture review; decisions in DECISIONS.md)

**OpenInk** is the working name; change it freely. **Licence: MIT.**

**What it is:** drop in any PDF, drag signatures, initials, dates and text onto it, edit its pages, sign it, and download it. It's free, it runs entirely on your device, it works offline, and it never uploads anything. It does the same job as DocuSign, done more simply and better.

**v1 (this plan in full):** the editor and signing it yourself.
**v2 (outlined in §11):** sending to other people, who sign and send it back.

This file is the spec. A person or an AI agent should be able to build v1 from it without asking. Anything it doesn't cover is a product decision, so stop and ask the owner.

### Clean-room rule
OpenInk does what DocuSign does, but nothing is taken from DocuSign: no code, name, logo, icons, colours, wording, illustrations, or screens traced from screenshots. Contributors must not decompile, scrape or reverse engineer DocuSign. Our design comes from §3, not from theirs. This keeps the MIT licence clean and the project out of legal trouble.

---

## 1. Decisions already made

| Topic | Decision |
|---|---|
| Scope of v1 | Editor + self-sign. Multi-party is v2. |
| Platform | Installable website (PWA): works offline on Windows, Mac, Linux, Android and iPhone. A desktop app may come later. |
| Storage | Fully local (IndexedDB). No server, no account, no upload, no analytics. |
| Look | Calm and minimal (§3). |
| Placed signature | The signature with a small ID line under it (§5). |
| Certificates | **Bring your own certificate (BYOC).** Everyone gets a free certificate the app makes for them; anyone can import their own (§6, D33). |
| Licence | MIT. |
| Hosting | Static files on GitHub Pages, hash routes, CSP in a meta tag (D1, D13). Anyone can self-host it or run it from any local static web server. |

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
- **One accent colour** for the primary action and the selection state (a deep ink blue is suggested). Everything else uses neutral greys. Each signature type gets a gentle tint only while it's being edited.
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
signatures   id, kind [signature|initials], source [draw|type|upload], ink, png (blob), width, height (points), isDefault, createdAt      (D52)
certificate  kind [self|imported], certDer, chainDer[], signingKey (non-extractable CryptoKey, self only), deviceKey (non-extractable AES-GCM CryptoKey),
             encryptedPkcs8 {salt?, nonce, ciphertext} (device-key or passphrase, D6), fingerprint
sources      id, documentId, bytes (blob, never modified), name, pageCount      (the original and each merged file)
documents    id, title, revision (integer, +1 per committed change), pages[] (see below), items[], formValues{},
             signed? {revision, sessionId, blob, certFingerprint, createdAt}, createdAt, updatedAt
history      documentId, undo[], redo[] (commands, capped at 100), committed with the document in one transaction
pictures     id, documentId, png (blob, never modified)      (the document's own copy of each signature placed in it, D51)
```
A **page** is `{ pageId, sourceId, sourceIndex, rotation }`, in display order. An **item** is `{ id, type, pageId, x, y, w, h, rotation, props, locked }`, with the rectangle in PDF points in the page's unrotated CropBox space, origin top-left (D10). A document shows "Signed" when `signed.revision` equals `revision`. The sources are never changed: the signed file is built fresh from sources + pages + items + form values at Finish. That makes undo and re-export safe.

---

## 9. Security and privacy rules

- **Nothing leaves the device.** This is enforced by the CSP and checked in CI: Playwright records network requests during a full drop → edit → sign → download flow and fails on any method other than GET, any query string, or any path not in the build's asset list (D13).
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

## 11. v2 outline: signing with other people (not built in v1)

The PDF is the envelope: no server, and the file carries everything.
- **Prepare:** add recipients (name, email, colour) and assign fields to each one. A manifest (JSON) is embedded in the PDF as an attachment.
- **Share:** you sign your part and send the file any way you like, with a ready-made message.
- **They sign:** they open OpenInk, drop the file, see only their fields highlighted with a "Next field" bar, sign, and send it back. Each signature is an incremental update, so earlier ones stay valid. No full rewrite may happen after the first signature, so the manifest and every assignable field go in before it (D21).
- **Audit trail:** an embedded, append-only JSON log (consent, fields filled, signed, declined, device and time), covered by each signature.
- **Completed:** dropping the returned file updates your library: "2 of 2 signed, unchanged".
- Also in v2: templates with roles, signing order, decline, and an optional verified timestamp (sends only a hash; off by default).
- Trade-offs to state plainly: no automatic emails or reminders, signer identity is self-declared unless they bring a certificate, and losing the device loses the files without a backup.

---

## 12. Legal notes

E-signatures are valid for NDAs and most contracts under the US ESIGN Act and UETA, EU/UK eIDAS ("simple electronic signature"), India's IT Act 2000, and the law in most other countries, when there's intent, consent, attribution and integrity. v1 covers intent and consent (the Finish wording), integrity (digital signature) and basic attribution (certificate name and ID line). Excluded: wills, court documents, some property deeds, and anything that requires wet ink locally. This section is internal guidance: shipped help copy uses neutral wording, with a "not legal advice" note, until a qualified person reviews it (O1).
