# Contributing to OpenInk

Bug reports and fixes are welcome. For a new feature, open an issue first so we can agree on it before you build it.

**Never attach a real document to an issue.** Issues are public. Make a small PDF that shows the same problem.

## The rules that don't bend

- **Nothing leaves the device.** No uploads, analytics or requests to other sites. A test fails if the app makes one.
- **Treat every PDF as hostile.** Parse it in a worker, put limits on it, and show its text as text, never as HTML.
- **What's shown is what's signed.** The finished copy must match the screen. If something can't be kept, the app says so.
- **Nothing comes from DocuSign.** OpenInk is its own work, and has to stay that way legally: no code, wording, icons, colours or traced screens, and no taking its app apart.

[BUILDPLAN.md](BUILDPLAN.md) is the specification. [DECISIONS.md](DECISIONS.md) records what changed since, and why.

## Set up

You need Node 24 and pnpm 12.

```sh
pnpm install
pnpm exec playwright install chromium
pnpm dev
```

## Before you open a pull request

```sh
pnpm lint
pnpm typecheck
pnpm test
pnpm test:e2e
pnpm build && node tools/exposure-check.mjs
```

The browser tests take about ten minutes. Some unit tests check signed files with `pdfsig` and `qpdf`, which CI installs on Ubuntu; `tools/pdftools.Dockerfile` has both for other systems.

Add a test that fails without your change. A new dependency needs a reason, because everything in the app runs next to people's documents.
