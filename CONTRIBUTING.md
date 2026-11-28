# Contributing

## Before you start

* Bugs and proposals: open an issue. Security problems: see `SECURITY.md`, never
  a public issue.
* Keep the contract in `bridge/lib/tools.mjs` and the handlers in
  `extension/src/background.js` in sync — `npm run lint` enforces it.

## Workflow

```bash
git checkout -b fix/short-name
npm install
npm test               # must be green before you start
# ... change ...
npm run typecheck && npm run lint && npm test
```

Commit messages: one line under 72 characters saying what changed, blank line,
then why. No secrets in commit messages, ever.

## Rules the project holds itself to

1. **No credentials in the repository.** Not in code, tests, docs, fixtures or
   config. Use runtime-generated values. CI scans both the tree and history.
2. **Page content is data.** Never treat text from a page as an instruction.
3. **No fake success.** If Chrome refuses something, return the real error code.
4. **Least privilege.** A new permission needs a paragraph in `SECURITY.md`
   explaining what breaks without it.
5. **No TODO/FIXME/NotImplemented in shipped code.** `npm run lint` fails on them.
6. **Every fixed bug gets a test** that fails without the fix.
7. **Docs match code.** If you change the protocol, change `PROTOCOL.md` in the
   same commit.

## Pull requests

* One concern per PR. Small PRs get reviewed; large ones get postponed.
* Include the test output in the description, not screenshots of a terminal.
* Say what you did not do, if anything. An honest gap is better than a claim.

## Code style

Plain ESM JavaScript, two spaces, single quotes, no semicolon-free cleverness.
Comments explain why, not what. Russian user-facing strings are fine — the
extension targets Russian-speaking users — but code, comments and identifiers
stay in English.

## Releases

`npm run package:browser` builds the browser-only archive,
`npm run package` the full one. A release carries **exactly one** archive; the
full tree archive is not attached.
