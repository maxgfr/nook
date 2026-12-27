import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useLockControls, useVault, AUTO_LOCK_MINUTES } from '../app/VaultProvider'
import { MIN_PASSPHRASE_LENGTH } from '../../core/crypto/kdf'
import { exportParts, readExport } from '../../core/exportFile'
import { SHARE_FILE_EXTENSION } from '../../core/share'
import type { StorageSurvey } from '../../core/storage/wipe'
import { clearAppCache, isEmpty } from '../../core/storage/wipe'
import { EMBED_PROVIDERS, type WebAccess } from '../../core/policy'
import { HISTORY_LIMIT } from '../../core/model/types'
import { readSnapshotPolicy, writeSnapshotPolicy, type SnapshotPolicy } from '../app/snapshots'
import { readWebAccess, writeWebAccess } from '../app/webAccess'
import { checkForUpdate, useUpdateState, type UpdateState } from '../app/updates'
import { describeVersion } from '../app/version'
import { drafts } from '../editor/drafts'
import { sync } from '../sync/switch'
import { SyncPanel } from '../sync/SyncPanel'
import { Button } from '../design/Button'
import { ConfirmDialog } from '../design/ConfirmDialog'
import { Switch } from '../design/Switch'
import { download } from '../design/download'

/**
 * Settings: how the vault is protected, how to get the data out, and how to
 * destroy it.
 *
 * The order is on purpose. Someone who came here to erase everything walks past
 * the export on the way, which is the one thing they may regret not doing — so
 * nothing may come between those two. Version sits last, below the danger, in
 * the place people look for it.
 */

const WIPE_WORD = 'ERASE'

export function SettingsDialog({
  open,
  onClose,
  onOpenShare,
}: {
  open: boolean
  onClose: () => void
  /** Called with the text of a page someone sent as a file. */
  onOpenShare: (text: string) => void
}) {
  const vault = useVault()
  const { lock } = useLockControls()
  const dialog = useRef<HTMLDialogElement>(null)

  const [busy, setBusy] = useState<string | null>(null)
  const [message, setMessage] = useState<string | null>(null)
  const [passphrase, setPassphrase] = useState('')
  const [confirmation, setConfirmation] = useState('')
  const [exported, setExported] = useState(false)
  /** Files the last export held that no page shows, and whether deleting them is being confirmed. */
  const [unused, setUnused] = useState<readonly { id: string; name: string }[]>([])
  const [confirmingUnused, setConfirmingUnused] = useState(false)
  const [wipeWord, setWipeWord] = useState('')
  const [remaining, setRemaining] = useState<StorageSurvey | null>(null)
  /** Counts the panels shown: one whose keep was forgotten is of no more use. */
  const [panel, setPanel] = useState(0)

  useEffect(() => {
    const element = dialog.current
    if (!element) return
    if (open && !element.open) element.showModal()
    if (!open && element.open) element.close()
  }, [open])

  const protection = vault.protection.kind

  const run = async (label: string, task: () => Promise<string | void>) => {
    setBusy(label)
    setMessage(null)
    try {
      setMessage((await task()) ?? null)
    } catch (cause) {
      setMessage(cause instanceof Error ? cause.message : String(cause))
    } finally {
      setBusy(null)
    }
  }

  const exportAll = () =>
    run('export', async () => {
      const saved = await drafts.flush()
      const data = await vault.exportAll()
      download(`nook-${data.exportedAt.slice(0, 10)}.json`, exportParts(data), 'application/json')
      // On a full disk the copy is still worth having, but it is not the whole
      // notebook: neither the message nor the passphrase may take it for one.
      setExported(saved)
      // What is not saved yet may be what shows them.
      setUnused(saved ? await vault.unusedFiles() : [])
      return saved
        ? `${data.docs.length} page(s) exported.`
        : `${data.docs.length} page(s) exported, without what you last wrote: it could not be saved yet.`
    })

  const importFile = (file: File) =>
    run('import', async () => {
      // A page somebody sent is read first, and only then imported.
      if (file.name.toLowerCase().endsWith(SHARE_FILE_EXTENSION)) {
        onOpenShare(await file.text())
        return undefined
      }
      const count = await vault.importAll(await readExport(file), 'merge')
      return `${count} page(s) imported.`
    })

  return (
    <dialog
      ref={dialog}
      aria-label="Settings"
      onCancel={(event) => {
        event.preventDefault()
        onClose()
      }}
      onClick={(event) => {
        if (event.target === dialog.current) onClose()
      }}
      className="m-auto w-[min(34rem,calc(100vw-2rem))] rounded-lg border border-line bg-raised p-0 text-ink shadow-modal"
    >
      <header className="flex items-center justify-between border-b border-line px-5 py-3">
        <h2 className="text-md font-semibold tracking-tight">Settings</h2>
        <Button size="sm" onClick={onClose}>
          Close
        </Button>
      </header>

      <div className="max-h-[70vh] overflow-y-auto px-5 py-4">
        <Section title="Protection">
          {protection === 'device' ? (
            <>
              <p>
                Your notes are encrypted (XChaCha20-Poly1305, via pqbox) with a key stored in this
                browser, next to them. Anyone who can read this browser’s storage — a copy of the
                disk or profile, someone using this session, or another site served from this same
                address — can read the key as well.
              </p>
              <p className="mt-2">
                A passphrase closes that gap. Everything is re-encrypted under a new key, which is
                kept only encrypted under your passphrase (Argon2id), and the vault locks itself
                after {AUTO_LOCK_MINUTES} minutes of inactivity.
              </p>
              <p className="mt-2 text-danger">
                There is no recovery. If you forget it, the notes are gone — export them first.
              </p>

              <div className="mt-3 flex flex-wrap items-center gap-2">
                <input
                  type="password"
                  autoComplete="new-password"
                  value={passphrase}
                  onChange={(event) => setPassphrase(event.target.value)}
                  aria-label="New passphrase"
                  placeholder={`At least ${MIN_PASSPHRASE_LENGTH} characters`}
                  className="h-8 min-w-56 flex-1 rounded-sm border border-line bg-surface px-2.5 text-sm outline-none placeholder:text-ink-faint"
                />
                <input
                  type="password"
                  autoComplete="new-password"
                  value={confirmation}
                  onChange={(event) => setConfirmation(event.target.value)}
                  aria-label="New passphrase again"
                  placeholder="The same, once more"
                  className="h-8 min-w-56 flex-1 rounded-sm border border-line bg-surface px-2.5 text-sm outline-none placeholder:text-ink-faint"
                />
                <Button
                  tone="primary"
                  size="sm"
                  // Typed twice, because a slip in a field nobody can read
                  // would lock the notes for good. Gated on an export, not on a checkbox: the only honest way
                  // to make an irreversible step safe is to have made a copy.
                  disabled={
                    !exported ||
                    passphrase.length < MIN_PASSPHRASE_LENGTH ||
                    passphrase !== confirmation ||
                    busy !== null
                  }
                  onClick={() =>
                    void run('passphrase', async () => {
                      await vault.enablePassphrase(passphrase)
                      setPassphrase('')
                      setConfirmation('')
                      return 'This vault now requires your passphrase.'
                    })
                  }
                >
                  {busy === 'passphrase' ? 'Re-encrypting…' : 'Protect with a passphrase'}
                </Button>
              </div>
              {confirmation !== '' && passphrase !== confirmation && (
                <p className="mt-2 text-xs text-warning">These two do not match.</p>
              )}
              {!exported && (
                <p className="mt-2 text-xs text-ink-faint">
                  Export your notes below first — the button unlocks once you have a copy.
                </p>
              )}
            </>
          ) : (
            <>
              <p>This vault is protected by a passphrase and locks itself when left idle.</p>
              <div className="mt-3 flex flex-wrap gap-2">
                <Button size="sm" onClick={lock}>
                  Lock now
                </Button>
                <Button
                  size="sm"
                  disabled={busy !== null}
                  onClick={() =>
                    void run('device', async () => {
                      await vault.disablePassphrase()
                      return 'Passphrase removed. The notes stay encrypted on this device.'
                    })
                  }
                >
                  {busy === 'device' ? 'Re-encrypting…' : 'Remove the passphrase'}
                </Button>
              </div>
            </>
          )}
        </Section>

        <SnapshotSection />

        <WebSection />

        {/* Before the export, which nothing may separate from what follows it. */}
        {open && !remaining && (
          <Section title="Your own storage">
            <SyncPanel key={panel} />
          </Section>
        )}

        <Section title="Your data">
          <p>
            The export is a plain JSON file holding every page. It is readable by anything, so keep
            it somewhere you trust.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={busy !== null} onClick={() => void exportAll()}>
              {busy === 'export' ? 'Exporting…' : 'Export everything'}
            </Button>
            <label className="inline-flex h-6 cursor-pointer items-center rounded-sm px-2 text-xs text-ink-muted transition-colors duration-(--nook-dur-fast) ease-nook hover:bg-hover hover:text-ink">
              Import a file
              <input
                type="file"
                accept={`application/json,.json,${SHARE_FILE_EXTENSION}`}
                className="sr-only"
                onChange={(event) => {
                  const file = event.target.files?.[0]
                  event.target.value = ''
                  if (file) void importFile(file)
                }}
              />
            </label>
          </div>
          {unused.length > 0 && (
            <div className="mt-2">
              <p className="text-xs text-warning">
                {unused.length} file(s) in this export belong to no page any more. They were left by
                pages you deleted or pictures you took out, and are still stored:{' '}
                {unused.map(({ name }) => name).join(', ')}
              </p>
              <Button
                size="sm"
                className="mt-2"
                disabled={busy !== null}
                onClick={() => setConfirmingUnused(true)}
              >
                Delete these files
              </Button>
            </div>
          )}
          <ConfirmDialog
            open={confirmingUnused}
            title={`Delete ${unused.length} file(s)?`}
            confirmLabel="Delete"
            onCancel={() => setConfirmingUnused(false)}
            onConfirm={() => {
              setConfirmingUnused(false)
              void run('unused', async () => {
                if (!(await drafts.flush())) return 'Nothing deleted: a page is not saved yet.'
                const count = await vault.deleteUnusedFiles(unused.map(({ id }) => id))
                setUnused([])
                return `${count} file(s) deleted.`
              })
            }}
          >
            <p>
              No page shows them, not even in a kept version. The export you just made still holds
              them; here they cannot be brought back, not even by undoing in an open page.
            </p>
          </ConfirmDialog>
          <p className="mt-2 text-xs text-ink-faint">
            Importing merges into what is already here; pages that would collide are given new
            identifiers rather than overwriting anything. A page someone sent you (
            {SHARE_FILE_EXTENSION}) opens here too.
          </p>
        </Section>

        <Section title="Erase everything" tone="danger">
          <p>
            This destroys Nook’s database, caches, service worker and stored preferences, then reads
            the storage back to show you what is left. Other sites served from the same address keep
            theirs, and a copy on a storage of your own stays there as it was at its last sync.
          </p>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              value={wipeWord}
              onChange={(event) => setWipeWord(event.target.value)}
              aria-label={`Type ${WIPE_WORD} to confirm`}
              placeholder={`Type ${WIPE_WORD}`}
              className="h-8 w-40 rounded-sm border border-line bg-surface px-2.5 text-sm outline-none placeholder:text-ink-faint"
            />
            <Button
              tone="danger"
              size="sm"
              disabled={wipeWord !== WIPE_WORD || busy !== null}
              onClick={() =>
                void run('wipe', async () => {
                  // The way to the reader's own storage goes first: with it
                  // still here, what is erased could come back.
                  try {
                    await sync.forget()
                  } catch {
                    return 'Nothing was erased: the settings of your own storage could not be. Close the other Nook windows, then try again.'
                  } finally {
                    setPanel((current) => current + 1)
                  }
                  setRemaining(await vault.wipe())
                })
              }
            >
              {busy === 'wipe' ? 'Erasing…' : 'Erase everything'}
            </Button>
          </div>

          {remaining && (
            <div role="status" className="mt-3 rounded-sm border border-line p-3 text-xs">
              {isEmpty(remaining) ? (
                <p className="text-success">
                  Nothing left: no database, no cache, no service worker, no stored keys. Reload to
                  start over.
                </p>
              ) : (
                <p className="text-warning">
                  Something remains — databases: {remaining.databases?.join(', ') || 'unknown'},
                  caches: {remaining.caches.length}, service workers: {remaining.serviceWorkers}.
                </p>
              )}
            </div>
          )}
        </Section>

        <VersionSection />

        {message && (
          <p role="status" className="mt-4 text-sm text-ink-muted">
            {message}
          </p>
        )}
      </div>
    </dialog>
  )
}

/**
 * How often a page keeps a version of itself.
 *
 * Twenty versions are kept per page, so the interval decides what span they
 * cover rather than how many there are: every five minutes spends the lot on
 * an afternoon, every hour covers a week of ordinary use. Neither is right for
 * everyone, which is why it is here and not a constant.
 *
 * Applies from the next save, with no reload — unlike the web switches, this
 * one changes nothing about what the page is allowed to do.
 */
function SnapshotSection() {
  const [policy, setPolicy] = useState<SnapshotPolicy>(readSnapshotPolicy)
  const [unsaved, setUnsaved] = useState(false)

  const update = (next: SnapshotPolicy) => {
    setPolicy(next)
    setUnsaved(!writeSnapshotPolicy(next))
  }

  return (
    <Section title="Snapshots">
      <p>
        A page keeps up to {HISTORY_LIMIT} past versions, inside its own encrypted record. You can
        keep one at any moment with the <strong className="text-ink">Snapshot</strong> button above
        a page — that one is never dropped in favour of an automatic one.
      </p>

      <div className="mt-2 -ml-2">
        <Switch
          checked={policy.automatic}
          onChange={(automatic) => update({ ...policy, automatic })}
          label="Keep versions automatically"
        >
          Off, only the snapshots you ask for are kept. On, an edit files one whenever the newest is
          older than the interval below — so a burst of typing produces one version, not fifty.
        </Switch>
      </div>

      <label className="mt-2 flex flex-wrap items-center gap-2">
        <span className="text-sm">Not more often than every</span>
        <input
          type="number"
          min={1}
          max={7 * 24 * 60}
          value={policy.everyMinutes}
          disabled={!policy.automatic}
          onChange={(event) => update({ ...policy, everyMinutes: Number(event.target.value) })}
          aria-label="Minutes between automatic snapshots"
          className="h-8 w-24 rounded-sm border border-line bg-surface px-2.5 text-sm outline-none disabled:opacity-45"
        />
        <span className="text-sm">minutes</span>
      </label>
      <p className="mt-1 text-xs text-ink-faint">
        {describeInterval(policy.everyMinutes)} Nothing is ever deleted to make this faster — the
        interval only decides how far back {HISTORY_LIMIT} versions reach.
      </p>
      {unsaved && (
        <p role="status" className="mt-2 text-xs text-warning">
          This browser refused to store the choice — its storage for this site is full or blocked —
          so it applies until you reload, then goes back to what it was.
        </p>
      )}
    </Section>
  )
}

function describeInterval(minutes: number): string {
  if (minutes >= 60 && minutes % 60 === 0) {
    const hours = minutes / 60
    return `That is every ${hours} hour${hours > 1 ? 's' : ''}.`
  }
  return `That is every ${minutes} minute${minutes > 1 ? 's' : ''}.`
}

/**
 * The two switches that let the web in.
 *
 * Both are off, and both cost something real. The rule followed here is that a
 * setting which weakens a promise has to state what it weakens, in the words
 * someone would use to describe it afterwards — not "may share data with third
 * parties", but "tells Google you are watching it".
 *
 * Turning one **on** goes through a confirmation. Turning one **off** does not:
 * ceremony belongs on the way out of safety, never on the way back into it.
 *
 * Applying a change means reloading, because the policy that allows a picture
 * from the web is parsed with the document and cannot be widened afterwards.
 * `ui/app/boot.ts` does the redirecting; here we only have to write the choice
 * down and reload.
 */
function WebSection() {
  const [access, setAccess] = useState<WebAccess>(readWebAccess)
  const [pending, setPending] = useState<keyof WebAccess | null>(null)
  const [refused, setRefused] = useState(false)

  const apply = (next: WebAccess) => {
    writeWebAccess(next)
    // Read back rather than trust the write. Private browsing can refuse
    // storage, and a switch that flips on screen without surviving the reload
    // would be the interface lying about the policy actually in force.
    const stored = readWebAccess()
    if (
      stored.remoteImages !== next.remoteImages ||
      stored.externalEmbeds !== next.externalEmbeds
    ) {
      setAccess(stored)
      setRefused(true)
      return
    }
    globalThis.location.reload()
  }

  const set = (key: keyof WebAccess, value: boolean) => {
    if (value) {
      setPending(key)
      return
    }
    apply({ ...access, [key]: false })
  }

  const providers = EMBED_PROVIDERS.map((provider) => provider.label).join(' and ')

  return (
    <Section title="The web">
      <p>
        By default this page cannot make a request of any kind. These two switches change what it
        may show from other sites, each in a way you can name.
      </p>

      <div className="mt-2 -ml-2">
        <Switch
          checked={access.remoteImages}
          onChange={(next) => set('remoteImages', next)}
          label="Pictures from the web"
        >
          Off, Nook only shows pictures it holds itself, encrypted. On, a page may load a picture
          from the site hosting it — which learns your address and the fact that you are reading
          that page, every time you open it. Nook will always offer to copy the picture into the
          vault instead, which asks once and never again.
        </Switch>

        <Switch
          checked={access.externalEmbeds}
          onChange={(next) => set('externalEmbeds', next)}
          label="Players from the web"
        >
          Off, a video block shows where it points and contacts nobody. On, a page may hold a{' '}
          {providers} player. The page itself still cannot make a request — that part is not a
          setting — but the player is another document inside it, and that one can. Watching a note
          will tell them you are watching it.
        </Switch>
      </div>

      <p className="mt-2 text-xs text-ink-faint">
        Each switch changes the address Nook runs at, so the address bar always says which of the
        two is in force. Erasing everything puts both back to off.
      </p>

      {refused && (
        <p role="status" className="mt-2 text-xs text-warning">
          This browser refused to store the choice, so it could not be applied — a policy Nook
          cannot remember is one it cannot put in force on the next load. Private browsing is the
          usual cause.
        </p>
      )}

      <ConfirmDialog
        open={pending !== null}
        title={pending === 'remoteImages' ? 'Let pictures load from the web?' : 'Let players run?'}
        confirmLabel="Turn it on"
        onCancel={() => setPending(null)}
        onConfirm={() => {
          const key = pending
          setPending(null)
          if (key) apply({ ...access, [key]: true })
        }}
      >
        {pending === 'remoteImages' ? (
          <p>
            Nook will stop being able to say that nothing leaves this machine. A site hosting a
            picture in one of your notes will learn your address and when you read that note. Your
            notes stay encrypted, and that site gets none of them.
          </p>
        ) : (
          <p>
            Nook will stop being able to say that nothing leaves this machine. Opening a note with a
            player in it will tell {providers} that you are opening it. Your notes stay encrypted,
            and neither gets any of them.
          </p>
        )}
      </ConfirmDialog>
    </Section>
  )
}

/**
 * Which version is running, and the two ways of moving off it.
 *
 * An application that works offline is the one kind that can be a year out of
 * date without anything going wrong enough to notice — the copy on a phone
 * keeps opening, so nothing ever raises the question. This section raises it.
 *
 * The line itself is monospaced and selectable because its purpose is to be
 * copied: into a bug report, or read aloud to somebody asking what you are
 * running.
 *
 * Two buttons, and they are not the same thing. **Check for updates** asks the
 * host whether it has anything newer. **Reload** is the repair for the case
 * where the answer no longer helps — a worker stuck on files it will not let
 * go of. It throws away the copy of the program and fetches it again, and it
 * says, on screen, that it leaves the notes alone. A button next to the words
 * "Erase everything" has to be unambiguous about which of the two it is.
 */
function VersionSection() {
  const update = useUpdateState()
  const [reloading, setReloading] = useState(false)

  const reload = async () => {
    setReloading(true)
    await clearAppCache()
    globalThis.location.reload()
  }

  return (
    <Section title="Version">
      <p className="font-mono text-sm text-ink select-all">{describeVersion()}</p>

      <p role="status" className="mt-2">
        {STATUS[update]}
      </p>

      <div className="mt-3 flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          disabled={update === 'unsupported' || update === 'checking' || reloading}
          onClick={() => void checkForUpdate()}
        >
          {update === 'checking' ? 'Checking…' : 'Check for updates'}
        </Button>
        <Button
          size="sm"
          tone={update === 'ready' ? 'primary' : 'neutral'}
          disabled={reloading}
          onClick={() => void reload()}
        >
          {reloading ? 'Reloading…' : 'Reload'}
        </Button>
      </div>

      <p className="mt-2 text-xs text-ink-faint">
        Reload throws away the copy of Nook this browser is holding and fetches it again. Your notes
        and every setting on this page are untouched — it empties the cache of the program, never of
        the data.
      </p>
      <p className="mt-2 text-xs text-ink-faint">
        Checking asks the site Nook was loaded from whether it has a newer version. Nothing from a
        note is involved: it learns that you opened Nook, which serving you the page had already
        told it.
      </p>
      <p className="mt-2 text-xs">
        <a href="./about/" target="_blank" rel="noopener" className="underline hover:text-ink">
          What Nook does, and its limits
        </a>
      </p>
    </Section>
  )
}

const STATUS: Record<UpdateState, string> = {
  // Development, or a browser without service workers. Saying nothing at all
  // here would read as "up to date", which is a claim this build cannot make.
  unsupported: 'This copy is not watched for updates — it is running without a service worker.',
  idle: 'Up to date.',
  unreachable:
    'Could not check for a newer version: the site did not answer. This copy works without it.',
  checking: 'Asking for a newer version…',
  ready: 'A new version is ready. Reload to move onto it.',
}

function Section({
  title,
  tone,
  children,
}: {
  title: string
  tone?: 'danger'
  children: ReactNode
}) {
  return (
    <section className="border-b border-line py-4 first:pt-0 last:border-0 last:pb-0">
      <h3
        className={`text-xs font-medium tracking-wide uppercase ${tone === 'danger' ? 'text-danger' : 'text-ink-faint'}`}
      >
        {title}
      </h3>
      <div className="mt-2 text-sm text-ink-muted">{children}</div>
    </section>
  )
}
