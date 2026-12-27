<div align="center">
  <img src="public/favicon.svg" width="72" height="72" alt="">
  <h1>Nook</h1>
  <p><strong>A notebook that talks to nobody.</strong></p>
  <p>
    <a href="https://nook.maxgfr.fr/">Open the app</a> ·
    <a href="#what-it-does">Features</a> ·
    <a href="#what-nook-protects-and-what-it-does-not">Security</a>
  </p>
</div>

---

Nook is a note-taking tool that runs entirely inside your browser. No account
and no server. Your notes are encrypted on your own machine, and stay there
unless you set up [a storage of your own](#your-own-storage-optional): the
page itself is configured so that it cannot make any outgoing request.

[![Demo: a passphrase opens the notebook, a page with a to-do list is written and linked to another one, the map shows how pages connect, and a search finds a word inside a note](docs/demo.webp)](https://nook.maxgfr.fr/)

It is a static site on GitHub Pages: the server sends files and never has
anything to receive back.

## The promise, and how it is kept

| Promise                              | Mechanism                                                                                           |
| ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| The page cannot make a request       | `connect-src 'none'` in the CSP of every document of the application, always — not a setting        |
| Nothing is fetched unless you say so | Two switches, both off, each naming what it costs — see [Letting the web in](#letting-the-web-in)   |
| A sync is yours, and off until then  | One hidden page, `localkeep.html`, sends sealed files to [your storage](#your-own-storage-optional) |
| Nobody disabled that by accident     | CI inspects the published bundle and fails if network-capable code gets in ([the guard][g])         |
| Your notes are encrypted on disk     | XChaCha20-Poly1305 via [pqbox][pq]; behind a passphrase, the key is unreadable without it           |
| Everything really can be erased      | Nook's database, caches, worker and keys erased (not other sites'), then an inventory of the rest   |
| It works offline                     | Precached and installable as a PWA                                                                  |
| You can tell which version you have  | Number, commit and date in Settings — with the two buttons that move you off it                     |

[g]: scripts/check-no-network.mjs
[pq]: https://github.com/maxgfr/pqbox

Out of the box, nothing leaves your machine. Three settings can change that: the
two switches, and a storage of your own. All are off, and none can be turned on
without a screen telling you what it gives away. The one thing they cannot touch
is the `connect-src 'none'` of the application: what a sync sends goes through a
page apart, `localkeep.html`, which holds none of your notes in the clear.

### Staying up to date

An application that works offline is the one kind that can be a year behind
without anything going wrong enough to notice — the copy on your phone keeps
opening, so nothing ever raises the question. Settings raises it: it names the
version you are running, and holds the two ways off it.

**Check for updates** asks the site Nook was loaded from whether it has a newer
one. That request is made by the browser's own service-worker machinery and not
by the page, so `connect-src 'none'` is untouched and [the guard][g] never sees
it go by — which is exactly why it is written down here instead of left to be
discovered. Nothing from a note is involved. The host learns that you opened
Nook, which serving you the page had already told it.

**Reload** throws away the copy of the program this browser is holding and
fetches it again. It is the repair for a service worker stuck on files it will
not let go of. Your notes and every setting are untouched: it empties the cache
of the program, never of the data. Erasing everything is a different button, in
a different section, and it says so.

## What it does

- **Write.** A block editor with a slash menu, drag handles, headings, lists,
  checkboxes, code and tables. A new page waits for its title, and Enter goes on
  to the text. There is no Save button; edits are written after
  a pause in typing, when the tab goes to the background, and when you leave the
  page. The same notebook can be open in several windows: what one writes, the
  others show. Opening Nook puts you back in the page you last wrote in.
- **Organise.** Pages nest to any depth. Every page keeps up to twenty past
  versions you can walk back through and restore from — filed automatically on
  an interval you choose, or kept the moment you press **Snapshot**. Any one of
  them can be restored, or deleted — deleting asks twice, because a version
  exists nowhere but inside its own page.
- **Connect.** `[[Wikilinks]]` resolve by title, and every page lists what links
  to it. A link to a page you have not written yet is offered as a page to
  create rather than reported as an error. `#tags` work anywhere.
- **Find.** `⌘K` searches titles, tags and the text inside pages, and doubles as
  a command palette — new page, new database, today's note.
- **Structure.** Databases with typed columns (text, number, select, date,
  checkbox, URL), shown as a table, a board or a calendar. The three are views
  of one set of rows, each with its own sort.
- **See the whole thing.** A map places every page on a plane you can pan and
  zoom, draws a line for every link, and remembers where you drag a card.
- **Print.** The reading column, without the application around it, with link
  destinations spelled out.
- **Nest.** A page can show another page inside it, read-only, with a link to
  the real one. Entirely local — it is the same vault and the same key. A page
  that embeds itself is caught and said so, rather than recursed into.
- **Leave.** Export everything as plain JSON, import it back, or destroy the lot
  and read the storage back to check.
- **Sync, if you want to.** Your other devices can have the same notebook,
  through [a storage of your own](#your-own-storage-optional).
- **Share.** A page travels as an encrypted copy, as a link or as a file. See
  [Sharing](#sharing-a-page), which is mostly about what sharing without a
  server cannot do.

### A feature removed on purpose

The editor's emoji picker downloads its data **and its images** from a CDN at
runtime. The CSP would block those requests and the menu would be silently
empty — the worst of both worlds. Rather than switching it off with an option,
the library is [replaced at build time][stub], so the network code is not merely
unreachable: it is never served. Emoji typed on the system keyboard work as
usual.

[stub]: src/ui/editor/emoji-mart-absent.ts

## Letting the web in

Two things people reasonably want — a picture hosted elsewhere, a video player
— cannot exist under a policy this strict, because the browser fetches both. So
each is a switch in Settings, off, and each says what it costs before it moves.

**A policy can only ever be tightened at runtime, never loosened.** A flag in
memory therefore cannot open `img-src`. So the build emits **two documents**:

| Document        | Pictures from the web | Players from the web |
| --------------- | --------------------- | -------------------- |
| `index.html`    | refused               | refused              |
| `open-web.html` | allowed               | YouTube, Vimeo       |

They are generated from the same bytes and their policies differ in exactly those
two directives — [the guard][g] fails the build if anything else differs, or if
`connect-src 'none'` is not identical in both. The second one also asks search
engines to leave it out, so that they know one address for Nook. Turning a switch on moves you to
the second document, and the application closes back, at boot, whichever half
you did **not** ask for. The address bar therefore always says which promise is
in force, and once closed a door cannot be reopened for the life of the page.

What each one actually gives away:

- **Pictures from the web** — the site hosting the picture learns your address
  and that you are reading that page, every time you open it. Nook always offers
  to copy the picture into the vault instead, which asks the host once and never
  again; the note is then self-contained, works offline and travels with an
  export. Some hosts refuse to be copied, and Nook says so rather than failing
  quietly.
- **Players from the web** — opening a note with a player in it tells YouTube or
  Vimeo that you opened it. The page around it still cannot make a request; the
  player is a separate document, and that one can. The frame sends the site's
  origin and never the path, so what leaves is "somebody on this site opened a
  player" — which is implied by embedding one. YouTube refuses to play without
  it, so withholding it bought no privacy and lost the feature.

With both off, a block that points at the web shows what it points at and
contacts nobody.

One directive is **absent** rather than present-but-useless: `frame-ancestors`.
A `<meta>` element cannot carry it — the specification excludes it, and Chrome
ignores it with an error — and a static host cannot set response headers. It
used to sit in the policy doing nothing while looking like it was doing
something. The guard now refuses any directive a `<meta>` cannot enforce.

## Your own storage (optional)

Settings can keep an encrypted copy of the notebook on a storage of your own
(GitHub, GitLab, Codeberg, S3, WebDAV, or a folder of yours, synced by Google
Drive or iCloud for example), with [localkeep][lk], and share it between your
devices. Off until you set it up: nothing of it runs before that.

- **Kept there:** every page and database, its kept versions, its place in the
  list and on the map, and the pictures. **Not kept:** your passphrase, any key
  of this device, the theme and the other switches. Each device has a passphrase
  of its own, or none.
- What two devices wrote is merged page by page, then paragraph by paragraph,
  and row by row and cell by cell in a database. When both changed the same
  paragraph, the page written last shows, and the other one can be put back from
  the panel.
- What one device deletes goes everywhere, unless another one changed it
  meanwhile, or is typing in it: it is kept then. A page whose parent is gone goes to the top of the
  list. A picture that a page still shows stays.
- The sync stops while the notebook is locked. **Erase everything** forgets the
  storage on this device first; the copy there, and your other devices, keep
  theirs.
- The storage sees an address, dates and the size of the file, never a title. The
  setup code opens the copy: keep it like a passphrase. With a folder, another
  device needs that folder too.

The application's `connect-src 'none'` does not change. A hidden frame does the
sending: `localkeep.html`, a page of this same site, loaded once a storage is set
up, whose own policy allows requests and nothing else. That is why `frame-src`
says `'self'` in both documents.

[lk]: https://github.com/maxgfr/localkeep

## Sharing a page

There is no server, so a shared page is a **copy**. Everything else follows from
that, and Nook says it on the screen where you press the button:

- **There is no revocation.** Once it has left, nothing can reach it. No such
  button is offered, because it could only be a lie.
- **There is no expiry.** You can ask that a page not be read after a date;
  Nook shows your reader that request and declines to open the page past it.
  That is a courtesy applied by the reader's copy of Nook, not a lock, and the
  reader is told exactly that — with a working button underneath.
- **The passphrase is the real protection**, and it is recommended rather than
  required. With one: Argon2id and XChaCha20-Poly1305, via pqbox, the same as
  the vault, and you send it by some other route than the link. Without one the page travels in
  the clear and anyone holding the link can read it — allowed, because that is
  a fine choice for a shopping list, and said plainly on both ends rather than
  made impossible. A _short_ passphrase is refused outright: it looks like
  protection without being any. Nook will suggest a strong one if you want it.

A share carries the page, its pictures, and nothing else — in particular **not
its history**, so the recipient does not receive every draft and every deleted
sentence. Under about 256 KB it goes as a link, in the URL fragment, which is
never sent to any server; above that Nook offers a file instead and explains
why, because long links get truncated in transit and fail at the far end with
nothing to say why. The reader opens that file from the empty screen, or from
Settings with **Import a file**.

Opening a share link does not create a notebook on the reader's machine. The
reader screen is rendered before the vault is ever opened; storage is touched
only if they press **Import into my notebook** — and then Nook opens the page it
has just created, so the copy is somewhere you can edit rather than somewhere
you have been told to go and look for.

## What Nook protects, and what it does not

All of Nook's cryptography comes from [pqbox][pq], compiled to WebAssembly and
bundled with the page; Nook implements none of its own. Every record (pages,
pictures, the index) is encrypted with XChaCha20-Poly1305 under one random
256-bit key, with the record's location in the authenticated data, so a record
copied over another fails to open instead of being silently swapped. This is
symmetric encryption only: there is no key exchange, post-quantum or otherwise,
because Nook sends nothing to anyone. The copy on a storage of your own is sealed
by localkeep, with pqbox as well, under a key of its own that is in the setup
code. What localkeep stores on this device (that key, the access token, its
safety copies) is encrypted under a key kept in the vault, behind the passphrase
if there is one.

`connect-src 'none'` protects against a mistake, not against malicious code: code
running in the page could ask `localkeep.html` to send something for it, as it
could already open a link. The guard on the published bundle is there for that.

**By default the key is stored in the browser, next to the notes.** The notes
are ciphertext on disk, but whoever can read this browser's storage — a copy
of your disk, your browser profile or a backup, another program running as
you, someone using _your_ unlocked session, or any other page of the same
origin — can read the key too. `nook.maxgfr.fr` serves nothing but Nook. Notes
left at its first address, `maxgfr.github.io/nook`, stay on an origin shared
with other sites until you erase them there.

**Turning on a passphrase is what protects the notes at rest.** Everything is
re-encrypted under a new key, which is then stored only encrypted under a key
derived from the passphrase with Argon2id (64 MiB, three passes, via pqbox);
the old key is destroyed, and the vault locks itself after 15 idle minutes.
There is no recovery — no server holds a copy — so Nook makes you export before
it will let you switch. One thing outlives the lock, in the memory of the window
only: text that could not be written, because the disk was full or another
window had just changed the passphrase. The lock screen says so, and unlocking
saves it.

One directive is worth naming, because it looks like a compromise and is not.
`script-src` allows `'wasm-unsafe-eval'`: Chrome refuses to compile a
WebAssembly module without it, and pqbox is one. It permits WebAssembly and
nothing else — not `eval()`, not `new Function()` — and the no-network promise
rests on `connect-src`, which is untouched. The build gate fails if plain
`'unsafe-eval'` ever appears.

## Architecture

Two halves, separated by a rule that CI enforces.

```
src/core/   Plain TypeScript — storage, encryption, model, search
src/ui/     React — components, editor, layout
```

The core imports neither React nor the editor; the interface never touches
IndexedDB or pqbox. That boundary is not a style convention —
[a test enforces it](src/core/architecture.test.ts) and breaks CI when it is
crossed. It is what lets the whole domain be tested without a browser, and the
interface be rebuilt without touching the data.

The core also does not know what a document's content _is_. It stores, encrypts
and indexes opaque JSON, which is why a database is simply a document with a
different shape inside — and why it inherits encryption, search, history and
export without a line of storage code of its own.

## Development

```bash
pnpm install
pnpm dev        # development server
pnpm test       # core tests, no browser
pnpm verify     # types, lint, tests, build, network guard
pnpm smoke      # drives a real browser through the whole product
pnpm e2e        # the sync, between two browsers (pnpm exec playwright install chromium)
```

`pnpm smoke` writes into `.smoke/`, which is gitignored: the browser profile it
drives, and the files the application genuinely downloads during the run. Those
used to land in the user's Downloads folder, which is not somewhere a test gets
to write.

`pnpm verify` is exactly what CI runs. `pnpm smoke` writes a note, links it,
searches it, maps it, locks the vault behind a passphrase, unlocks it, shares a
page and opens the share as a stranger would — against the built bundle, because
some defects only exist once the code is served. It caught the CSP blocking
WebAssembly, and a title field that looked like it lagged.

It also holds the checks the two-document design rests on, which are the kind of
claim that is worthless unless a browser is asked: that a policy inserted at
runtime is really enforced, that turning on pictures leaves players refused, and
that the strict document refuses both.

One thing `pnpm dev` cannot show you: there is no service worker in development,
so the version banner and everything around updating only exist in a real build.
Use `pnpm build && pnpm preview`.

### Commits, and the version number

The number in `package.json` is moved by CI, read off the commits, so that the
version shown in Settings is one nobody had to remember to bump. The sentence
stays the sentence this project writes — a Conventional Commits prefix goes in
front of it:

```
feat: Give Snapshot, Export and Share a key
fix: Make `verify` run the check that turned CI red
chore: Keep the files the tests download inside the project
```

`feat` moves the minor, `fix` and `perf` the patch, a trailing `!` or a
`BREAKING CHANGE:` paragraph the major — except below 1.0.0, where a break moves
the minor too, because calling the project stable should be a decision somebody
makes rather than one an exclamation mark makes for them. Anything else moves
nothing, and that is deliberate: a commit touching only this file does not
manufacture a release.

```bash
node scripts/bump-version.mjs   # what the next deployment would publish
```

## Run it on your own machine

```bash
docker compose up      # then open http://localhost:8080
```

Or without compose:

```bash
docker build -t nook .
docker run --rm -p 8080:8080 nook
```

The image and the published site serve the same files. The security policy
travels inside the HTML rather than in a response header — it has to, because a
static host cannot send headers — so the promise holds identically whoever is
serving it, and [the guard][g] runs inside the build so an image cannot ship a
bundle without it. What changes is only where the application itself comes from,
which for a program whose claim is that nothing leaves your machine is a
reasonable thing to want.

Your notes live in that browser, encrypted, exactly as they would on the
published site. Stopping the container does not touch them, and neither does
deleting the image.

## Host your own

1. Fork this repository.
2. Settings → Pages → Source: **GitHub Actions**.
3. Push to `main`.

The path is read from the repository's Pages settings: `/<repository>/` for a
fork, the root for one with a domain of its own. There is nothing to change in
the code.

## Licence

[MIT](LICENSE).
