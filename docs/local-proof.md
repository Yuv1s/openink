# Does anything leave the device?

OpenInk says your documents stay on your device. This is how that was checked, what came out, and what the check can't show. You can repeat it.

## What was done

On 25 December 2026, a built copy of OpenInk was served from the same computer. A script opened it in Chromium, opened a contract, typed a name and an email address, signed, finished, and downloaded the signed PDF. Three separate things watched, each keeping its own record:

1. **The server** wrote down every request that reached it, and the size of anything sent along.
2. **Chromium's own network log** recorded every request, name lookup and connection the browser made, to anywhere, and the bytes it sent. That includes the ones made by OpenInk's background workers.
3. **[rea](https://www.npmjs.com/package/rea-agents) 7.2.0**, a tool that inspects web pages, watched the page from outside for 45 seconds while the document was signed.

## What came out

| Question | Answer |
|---|---|
| Requests to any other address | None |
| Names looked up | `localhost` only |
| Requests that weren't a plain read of one of OpenInk's own files | None |
| Requests with a body, a query, an unusual header, or an unusual value in one a page can set | None |
| The typed name, email address or file name in anything that was sent | None |
| Data sent outside of web requests, as calls and streams do | None |
| WebSockets | None |
| What the page kept | On the device: its own database and offline copy, both called `openink`, and a note that the welcome was shown |

The server answered 218 requests, all for the app's own files. Chromium's log has 219, because it read one font a second time from its cache.

Chromium also pointed a socket at `2001:4860:4860::8888`, a public Google address. That is how it finds out if the computer has IPv6. It does so for any page, and sends nothing through it.

## What this doesn't show

- It is one path through the app, in one browser: Chromium 160, without extensions. A browser extension can read any page you open, including this one.
- It covers the version that was tested, [`62d2803`](https://github.com/Yuv1s/openink/commit/62d2803). The app's code is public, so you can check the one you use.
- Signing from a link came later, and it isn't covered. When you make a link or sign from one, a locked copy of the PDF goes to a server. The [privacy page](https://openinkapp.com/privacy.html) says what that server can see.
- rea doesn't see what a page's workers ask for, and it left out two requests because of the kind of address they had. Whatever reached the network is in Chromium's log.
- It looks for the name, email address and file name as they were typed. For the rest of the document, the check is that only plain reads of the app's own files were sent, with nothing added to them.
- Loading the app does reach a server. Cloudflare hosts it, and GitHub Pages hosts its old address, as it did when this was tested. Each sees your IP address when you visit, as any website does. Neither sees your documents.

OpenInk also works with the network off, once you've opened it: you can open, sign and save a document. That shows it needs no server for any of it.

## Repeat it

You need Node.js and pnpm. Put rea in a folder outside the repository, then run the script from the repository.

```
npm install --prefix ../rea rea-agents@7.2.0
pnpm install
pnpm exec playwright install chromium
pnpm build
node tools/local-proof.mjs ../rea ../proof
```

It checks the records itself, prints a summary, and leaves the three records and the signed PDF in `../proof`. Anything it finds is listed under `wrong`, and then it ends with an error. It does the same if a record is empty or rea missed part of the signing. To make sure that it can fail, copies of it were run with leaks put in on purpose: the typed name in an address, an extra header, a sent body, and a packet of the kind video calls use. Each was caught.
