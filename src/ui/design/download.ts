/**
 * Hands a file to the browser without touching the network.
 *
 * A `blob:` URL is same-origin by construction, so the policy that forbids
 * every outgoing request has nothing to object to — the bytes never leave the
 * tab. This is how every file Nook produces gets out: the export, a page as
 * Markdown, a shared page.
 *
 * One function rather than three near-copies. It was already duplicated between
 * the settings dialog and the editor, and a third caller is what makes that
 * indefensible.
 */
export function download(filename: string, contents: string | string[], type: string): void {
  const url = URL.createObjectURL(
    new Blob(typeof contents === 'string' ? [contents] : contents, { type }),
  )
  const link = document.createElement('a')
  link.href = url
  link.download = filename
  link.click()
  // Later, not now: some browsers only start reading the file after the click
  // has been handled, and a revoked address then saves an empty one.
  setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

/** Most filesystems stop at 255 bytes; letters outside ASCII take up to four. */
const LONGEST_STEM = 60

/**
 * A page title made safe to be a filename.
 *
 * Deliberately blunt: everything that is not a letter, a digit, a dot or a dash
 * becomes a dash. Titles can hold slashes and colons, which mean something to
 * a filesystem and nothing good. A letter is one in any alphabet: `Été` must
 * not be saved as `-t-`, nor a title in Arabic as a single dash.
 */
export function fileNameFrom(title: string, fallback: string, extension: string): string {
  const safe = title.normalize('NFC').replaceAll(/[^\p{L}\p{M}\p{N}_.-]+/gu, '-')
  // By code point, so that the cut never falls in the middle of a letter.
  const stem = [...safe].slice(0, LONGEST_STEM).join('')
  // Nothing but dashes, or a name starting with a dot, hides the file.
  const visible = /[\p{L}\p{N}]/u.test(stem) ? stem.replace(/^\.+/, '') : fallback
  return `${visible}${extension}`
}
