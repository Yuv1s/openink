<img src="public/icon.svg" width="64" alt="">

# OpenInk

Sign PDFs in your browser. Drop one in, add your signature, and download it. Your files stay on your device unless you send them.

**Use it:** https://openinkapp.com

OpenInk is free and open source. It has no account and no analytics, and signing a PDF yourself sends nothing anywhere; [here is how that was checked](docs/local-proof.md). After your first visit it works offline, and most browsers can install it as an app.

<p>
  <img src="docs/images/laptop.png" height="400" alt="An offer letter open in OpenInk on a laptop, with a signature, name and date filled in">
  <img src="docs/images/phone.png" height="400" alt="The same letter on a phone">
</p>

## What it does

- **Sign.** Draw, type or upload a signature, then drag it onto the page. Initials, date, name, email, company and job title work the same way.
- **Edit.** Add text, checkmarks, crosses, highlights, drawings, images and white boxes that cover what's under them.
- **Fill in forms.** Text fields, checkboxes, radio buttons and dropdowns that are already in the PDF can be filled in right on the page.
- **Find where to sign.** OpenInk looks for lines such as "Signature:" and "Date:" and suggests what goes there.
- **Arrange pages.** Turn, move, add and delete pages, or add another PDF.
- **Seal.** Each finished copy can carry a digital signature, so a PDF reader can tell if the file was changed later. OpenInk makes a certificate for you, or you can import your own.
- **Ask others to sign.** Choose who signs, in what order, and place the fields each person fills in. OpenInk makes a PDF, or a link where that is offered, that you send from your own email or messages. They open it in OpenInk, sign, and send it on or back to you. Nobody needs an account. Keep a document you send often as a template.
- **Verify.** Check the digital signatures in any PDF. For one that several people signed, see who has signed and save it as each person signed it.
- **Back up.** Save everything to one file and restore it on another device.

## Good to know

- **This isn't legal advice.** Whether an electronic signature holds depends on the document, the place and how it was signed. For something important, ask a qualified person.
- **A certificate OpenInk makes proves less than a bought one.** It shows that a file hasn't changed since it was sealed. It doesn't prove who you are, and Acrobat will say it doesn't know the signer. If you need that, import a certificate from a recognized authority.
- **OpenInk doesn't send email by itself.** You send the PDF or the link from your own account. With a PDF, OpenInk only knows who has signed once you open the one that came back. With a link, where that is offered, it looks for new signatures while it's open. There are no automatic reminders.
- **Whoever has a signing link can open the document** and sign as the person whose turn it is. That includes the email service that carries it. The file is locked before it leaves your device, and the server that carries it can't open it. A link works for 30 days after the day you made it, or until you stop it. Cloudflare, which runs the server, can restore a deleted copy for up to 30 days more, still locked.
- **OpenInk doesn't check who signs.** It checks that each person only filled in their own fields and that nothing else changed. Anyone who has the file can sign as the person it names. If it matters, call them and compare the check code.
- **Your browser holds your documents.** Clearing the site's data deletes them, and anyone who can use your browser profile can open them. Back up what matters, and use OpenInk only on a device you trust.
- **A white box only covers what's under it.** The text under it stays in the file, where someone can still find it. Don't use it to hide secrets.
- **Limits:** 100 MB and 1,000 pages a document. List boxes, password fields and XFA forms (an older kind of Adobe form) can't be filled in, and scripts inside a PDF never run.

## Run it yourself

You need Node 24 and pnpm 12.

```sh
pnpm install
pnpm dev
```

`pnpm build` puts the whole site in `dist/`. It's plain files, so any static web server can host it.

Your copy has no signing links until you run a link server of your own. It's in `server/`, and runs on Cloudflare's free plan:

1. In `server/wrangler.jsonc`, set `ORIGIN` to where your site is, such as `https://you.github.io`, with no path and no slash at the end.
2. In `server/`, run `pnpm install`, `pnpm exec wrangler login` and `pnpm run deploy`. The last one prints the server's address.
3. Put that address in `tools/exposure-check.mjs`, in place of ours, and build with it in `VITE_LINK_SERVER`. If GitHub builds your copy, change the address and the repository's name in `.github/workflows/ci.yml` too.

To change something, start with [CONTRIBUTING.md](CONTRIBUTING.md). If you find a security problem, [report it privately](https://github.com/Yuv1s/openink/security/advisories/new), not in an issue.

## Licence

[MIT](LICENSE)
