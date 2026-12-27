import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import {
  VaultProvider,
  useVault,
  useVaultIndex,
  type BootState,
  type LockControls,
} from './VaultProvider'
import { UnlockScreen } from '../lock/UnlockScreen'
import { SettingsDialog } from '../settings/SettingsDialog'
import { CanvasView } from '../canvas/CanvasView'
import { useNavigate, useOpenDocId, useRoute } from './router'
import { applyTheme, readTheme, type Theme } from './theme'
import { Sidebar } from '../sidebar/Sidebar'
import { Button, IconButton } from '../design/Button'
import { Icon } from '../design/Icon'
import { CommandPalette } from '../search/CommandPalette'
import { PageBoundary } from './PageBoundary'
import { OpenSettingsContext } from './openSettings'
import { applyUpdate, useUpdateState } from './updates'
import { shortcutLabel, useShortcut } from './shortcuts'
import { sync } from '../sync/switch'
import { drafts } from '../editor/drafts'
import { SHARE_FILE_EXTENSION, type SharedPage } from '../../core/share'
import type { DocId } from '../../core/model/types'

/**
 * The editor alone accounts for most of the application's weight. Taking it
 * out of the initial load makes the sidebar appear immediately, and its
 * chunk is only fetched when a page is opened. The service worker having
 * precached it, the application stays usable offline.
 */
const DocEditor = lazy(() =>
  import('../editor/DocEditor').then((module) => ({ default: module.DocEditor })),
)

/**
 * The reader for a shared page is loaded on demand: someone who never opens a
 * share should not pay for it, and someone who only opens a share should not
 * pay for the notebook.
 */
const ReaderView = lazy(() =>
  import('../share/ReaderView').then((module) => ({ default: module.ReaderView })),
)

const ImportSharedPage = lazy(() =>
  import('../share/ReaderView').then((module) => ({ default: module.ImportSharedPage })),
)

export function App() {
  const [theme, setTheme] = useState<Theme>(readTheme)
  useEffect(() => applyTheme(theme), [theme])
  const route = useRoute()

  /**
   * The shared page being imported, once its reader has asked for that.
   *
   * Held here rather than inside the reader because the vault has to outlive
   * the reader. Importing ends by opening the page it created, which changes
   * the address from `#/read/…` to `#/doc/…`; keeping the provider at this one
   * position across that change is what lets the notebook someone has just
   * unlocked stay unlocked, instead of asking for the passphrase again on
   * arrival at their own page.
   *
   * Kept with the share it came from: another link opened in this window
   * changes the address and nothing else, and has to be read for itself.
   */
  const [importing, setImporting] = useState<{ share: string; page: SharedPage } | null>(null)

  /**
   * The text of a `.nookshare` file being read.
   *
   * A share that is too big for a link comes as a file, and has to be opened
   * from here. It is too big for the address too, so it is held in memory.
   */
  const [sharedFile, setSharedFile] = useState<string | null>(null)
  const closeShare = () => {
    setImporting(null)
    setSharedFile(null)
  }

  const share = route.kind === 'read' ? route.payload : sharedFile
  const importedPage = importing !== null && importing.share === share ? importing.page : null

  // The share route is answered **before** the vault provider is mounted, and
  // that ordering is the guarantee: opening a link somebody sent must not
  // create an encrypted notebook on the reader's machine. Nothing touches
  // storage until they press the button that says it will.
  if (route.kind === 'read' && importedPage === null) {
    return (
      <Suspense fallback={<div className="h-full" aria-busy="true" />}>
        <PageBoundary key={route.payload}>
          <ReaderView
            payload={route.payload}
            onImport={(page) => setImporting({ share: route.payload, page })}
          />
        </PageBoundary>
      </Suspense>
    )
  }

  return (
    <VaultProvider fallback={Boot}>
      {route.kind === 'read' && importedPage !== null ? (
        <Suspense fallback={<div className="h-full" aria-busy="true" />}>
          <ImportSharedPage
            page={importedPage}
            onCancel={() => setImporting(null)}
            onDone={() => setImporting(null)}
          />
        </Suspense>
      ) : sharedFile !== null ? (
        <Suspense fallback={<div className="h-full" aria-busy="true" />}>
          <PageBoundary onLeave={closeShare}>
            {importedPage ? (
              <ImportSharedPage
                page={importedPage}
                onCancel={() => setImporting(null)}
                onDone={closeShare}
              />
            ) : (
              <ReaderView
                payload={sharedFile}
                onImport={(page) => setImporting({ share: sharedFile, page })}
                onClose={closeShare}
              />
            )}
          </PageBoundary>
        </Suspense>
      ) : (
        <Workspace theme={theme} onThemeChange={setTheme} onOpenShare={setSharedFile} />
      )}
    </VaultProvider>
  )
}

function Workspace({
  theme,
  onThemeChange,
  onOpenShare,
}: {
  theme: Theme
  onThemeChange: (t: Theme) => void
  /** Called with the text of a file someone sent. */
  onOpenShare: (text: string) => void
}) {
  const openId = useOpenDocId()
  const navigate = useNavigate()
  const index = useVaultIndex()
  const [paletteOpen, setPaletteOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [mapOpen, setMapOpen] = useState(false)
  // Only consulted below `md`, where the page list is a drawer over the page
  // rather than a column beside it.
  const [pagesOpen, setPagesOpen] = useState(false)

  // Handed down so a block that has just declined to load something can offer
  // to take you to the switch that would allow it. Stable, or every block in
  // the page would re-render whenever anything else here changed.
  const openSettings = useCallback(() => setSettingsOpen(true), [])

  // ⌘K on macOS, Ctrl+K elsewhere. The browser reserves neither.
  useShortcut('k', () => setPaletteOpen((current) => !current))

  // A page deleted in another tab, or a shared address matching nothing:
  // we fall back to the home screen rather than showing an
  // error for an identifier that simply no longer exists.
  // A page a sync took away stays while something typed in it is unsaved: saving
  // makes it again.
  const typed = useSyncExternalStore(
    useCallback((onChange: () => void) => drafts.subscribe(onChange), []),
    () => drafts.synced() && !index.docs[openId ?? ''] && drafts.unsavedIn((id) => id === openId),
  )
  const current = openId && (index.docs[openId] || typed) ? openId : null

  useResumeLastPage(current, navigate)

  if (mapOpen) {
    return (
      <CanvasView
        onOpen={(id) => {
          navigate(id)
          setMapOpen(false)
        }}
        onClose={() => setMapOpen(false)}
      />
    )
  }

  return (
    <div className="flex h-full">
      <Sidebar
        openId={current}
        onOpen={navigate}
        open={pagesOpen}
        onClose={() => setPagesOpen(false)}
      />
      <main className="flex min-w-0 flex-1 flex-col">
        {current ? (
          <Suspense fallback={<div className="flex-1" aria-busy="true" />}>
            <OpenSettingsContext value={openSettings}>
              <PageBoundary key={current}>
                <DocEditor docId={current} onOpenPages={() => setPagesOpen(true)} />
              </PageBoundary>
            </OpenSettingsContext>
          </Suspense>
        ) : (
          <Welcome
            // Only a sync takes a page away from under its reader.
            deleted={openId !== null && sync.isSetUp()}
            onOpenPages={() => setPagesOpen(true)}
            onOpenShare={onOpenShare}
          />
        )}
      </main>
      <BottomBar
        theme={theme}
        onThemeChange={onThemeChange}
        onOpenPalette={() => setPaletteOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        onOpenMap={() => setMapOpen(true)}
      />
      <SettingsDialog
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        onOpenShare={onOpenShare}
      />
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onOpenDoc={navigate}
      />
    </div>
  )
}

/**
 * Opens the page you were last in, when you arrive with no page named.
 *
 * "No page open" is the right thing to show someone who has no pages. Showing
 * it to someone with two hundred, every time they come back, is asking them to
 * find their way home each morning — the notebook already knows which page they
 * were on, because it knows which one they last wrote in.
 *
 * **Once per session, and only from the home address.** The guard is not
 * defensive habit: without it, closing a page would be impossible — the moment
 * the address became `#/`, this would put you straight back where you came
 * from. So it runs at startup and then stands aside for good. While the notebook
 * is synced, a page named at startup counts too: once another device deletes it,
 * the screen has to say so.
 *
 * An address naming a page always wins, so a link someone sent, a bookmark, or
 * a reload of the page you are reading all land where they say they will.
 */
function useResumeLastPage(current: DocId | null, navigate: (id: DocId | null) => void) {
  const index = useVaultIndex()
  const done = useRef(false)

  useEffect(() => {
    if (done.current) return
    done.current = current === null || sync.isSetUp()
    if (current !== null) return

    const mostRecent = Object.values(index.docs).toSorted((a, b) =>
      b.updatedAt.localeCompare(a.updatedAt),
    )[0]

    // No pages at all is the one case the empty state is genuinely for, and it
    // is the case where it teaches something: it offers the first page.
    if (mostRecent) navigate(mostRecent.id)
  }, [current, index, navigate])
}

/**
 * The application's empty state.
 *
 * It teaches the interface instead of noting its emptiness: the one useful
 * action is offered, and the product's promise is restated where it is put to
 * the test — on first launch, when you decide whether to trust it.
 */
function Welcome({
  deleted,
  onOpenPages,
  onOpenShare,
}: {
  /** The address names a page that is no longer in the notebook. */
  deleted: boolean
  onOpenPages: () => void
  onOpenShare: (text: string) => void
}) {
  const vault = useVault()
  const navigate = useNavigate()

  return (
    <div className="relative flex flex-1 flex-col items-center justify-center px-6 text-center">
      {/*
        Closing a page leaves you here with the notebook still full, and below
        `md` the page list is behind a drawer — so the way back to it has to
        exist on this screen too, not only in the editor's header.
      */}
      <div className="absolute top-3 left-3 md:hidden">
        <IconButton label="Pages" onClick={onOpenPages}>
          <Icon name="sidebar" />
        </IconButton>
      </div>
      <Icon name="page" className="size-7 text-ink-faint" />
      <h1 className="mt-4 text-lg font-semibold tracking-tight">No page open</h1>
      {deleted && (
        <p role="status" className="mt-2 max-w-sm text-sm text-warning">
          The page you were on was deleted, here or on another device. In Settings, “Your own
          storage” can put back what a sync removed.
        </p>
      )}
      <p className="mt-2 max-w-sm text-sm text-ink-muted">
        Your pages are encrypted and kept on this device. They leave it only if you share one, or
        set up a storage of your own, where they go encrypted.
      </p>
      <Button
        tone="primary"
        className="mt-6"
        onClick={() => void vault.createDoc().then((doc) => navigate(doc.id))}
      >
        New page
      </Button>
      <label className="mt-3 inline-flex min-h-8 cursor-pointer items-center rounded-sm px-3 text-sm text-ink-muted hover:bg-hover hover:text-ink">
        Open a page someone sent you ({SHARE_FILE_EXTENSION})
        <input
          type="file"
          className="sr-only"
          onChange={(event) => {
            const file = event.target.files?.[0]
            event.target.value = ''
            if (file) void file.text().then(onOpenShare)
          }}
        />
      </label>
    </div>
  )
}

function Boot({ state, controls }: { state: BootState; controls: LockControls }) {
  if (state.status === 'locked') {
    return <UnlockScreen controls={controls} {...(state.error ? { error: state.error } : {})} />
  }

  return (
    <div className="flex h-full items-center justify-center px-6 text-center">
      {state.status === 'opening' ? (
        // Deliberately silent: opening the vault takes a few milliseconds,
        // and a loading message that flashes is worse than nothing.
        <span className="sr-only">Opening the vault…</span>
      ) : (
        <div className="max-w-md">
          <h1 className="text-md font-semibold tracking-tight">The vault could not be opened</h1>
          <p className="mt-2 text-sm text-ink-muted">{state.error.message}</p>
          <p className="mt-4 text-xs text-ink-faint">
            If another Nook window is open, close it and reload.
          </p>
        </div>
      )}
    </div>
  )
}

/**
 * The one place a new version announces itself.
 *
 * It lives inside the bottom bar rather than as a banner of its own: that row
 * already wraps (see the comment inside `BottomBar`), so on a laptop this sits
 * to the left of the pills and on a phone it takes the line above them, with no
 * new positioning to invent and nothing overlapping the page being written.
 *
 * `accent-soft` rather than the solid accent — `tokens.css` reserves the accent
 * itself for the primary action, and here that is the Reload button, not the
 * strip around it.
 *
 * Dismissal is state, not storage. A version put off is put off for now; it
 * comes back on the next load, and immediately if a newer one arrives. Making
 * it permanent would recreate exactly the silence this whole feature exists to
 * break.
 */
function UpdateNotice() {
  const update = useUpdateState()
  const [dismissed, setDismissed] = useState(false)

  if (update !== 'ready' || dismissed) return null

  return (
    <div
      role="status"
      className="mr-auto flex min-h-7 flex-wrap items-center gap-1 rounded-lg border border-accent bg-accent-soft py-0.5 pr-0.5 pl-2.5 text-2xs text-ink backdrop-blur-sm"
    >
      A new version of Nook is ready.
      <Button size="sm" tone="primary" onClick={applyUpdate}>
        Reload
      </Button>
      <Button size="sm" onClick={() => setDismissed(true)}>
        Later
      </Button>
    </div>
  )
}

const THEMES: readonly { value: Theme; label: string }[] = [
  { value: 'system', label: 'System' },
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
]

function BottomBar({
  theme,
  onThemeChange,
  onOpenPalette,
  onOpenSettings,
  onOpenMap,
}: {
  theme: Theme
  onThemeChange: (theme: Theme) => void
  onOpenPalette: () => void
  onOpenSettings: () => void
  onOpenMap: () => void
}) {
  return (
    /*
      Right-aligned, and allowed to wrap.

      One row of six controls is 517px wide, which fits a laptop and hangs 127px
      off the side of a phone — the page scrolled sideways to reach chrome that
      should never have needed reaching. Wrapping costs a wide screen nothing
      (the row still fits on one line) and costs a narrow one one extra row.

      The bottom inset keeps it clear of a phone's home indicator.
    */
    <div className="pointer-events-none fixed right-3 bottom-[max(0.75rem,env(safe-area-inset-bottom))] left-3 flex flex-wrap items-center justify-end gap-1 *:pointer-events-auto">
      <UpdateNotice />
      <button
        type="button"
        onClick={onOpenPalette}
        className="flex h-7 items-center gap-1.5 rounded-lg border border-line bg-raised/90 px-2.5 text-2xs text-ink-faint backdrop-blur-sm transition-colors duration-(--nook-dur-fast) ease-nook hover:text-ink"
      >
        Search
        <kbd className="rounded-xs border border-line px-1 font-sans max-sm:hidden">
          {shortcutLabel('k')}
        </kbd>
      </button>
      <button
        type="button"
        onClick={onOpenMap}
        className="flex h-7 items-center rounded-lg border border-line bg-raised/90 px-2.5 text-2xs text-ink-faint backdrop-blur-sm transition-colors duration-(--nook-dur-fast) ease-nook hover:text-ink"
      >
        Map
      </button>
      <button
        type="button"
        onClick={onOpenSettings}
        className="flex h-7 items-center rounded-lg border border-line bg-raised/90 px-2.5 text-2xs text-ink-faint backdrop-blur-sm transition-colors duration-(--nook-dur-fast) ease-nook hover:text-ink"
      >
        Settings
      </button>
      <div
        role="radiogroup"
        aria-label="Theme"
        className="flex items-center gap-0.5 rounded-lg border border-line bg-raised/90 p-0.5 backdrop-blur-sm"
      >
        {THEMES.map((option) => {
          const selected = option.value === theme
          return (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onThemeChange(option.value)}
              className={[
                'rounded-sm px-2 py-1 text-2xs transition-colors duration-(--nook-dur-fast) ease-nook',
                selected ? 'bg-hover text-ink' : 'text-ink-faint hover:text-ink',
              ].join(' ')}
            >
              {option.label}
            </button>
          )
        })}
      </div>
    </div>
  )
}
