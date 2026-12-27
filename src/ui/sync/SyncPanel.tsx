import { useEffect, useRef, useState } from 'react'
import { readTheme } from '../app/theme'
import { Button } from '../design/Button'
import { sync } from './switch'

/**
 * A copy on a storage of the reader's own: localkeep's panel, in Nook's colours
 * (`tokens.css`). Nothing of it is loaded before it is asked for.
 */
export function SyncPanel() {
  const [open, setOpen] = useState(sync.isSetUp)
  const [failed, setFailed] = useState(false)
  /** What does not open on this device, and that the storage does not get. */
  const [leftOut, setLeftOut] = useState(0)
  const parent = useRef<HTMLDivElement>(null)

  useEffect(() => {
    if (!open) return
    let active = true
    let stop = () => {}
    const show = async () => {
      const { countUnreadable, getKeep, mountPanel } = await sync.load()
      const keep = await getKeep()
      if (!active || !parent.current) return
      const theme = readTheme()
      const unmount = mountPanel(parent.current, keep, {
        lang: 'en',
        heading: 4,
        // Nook has its own export, just below.
        files: false,
        ...(theme === 'system' ? {} : { theme }),
      })
      const leave = keep.subscribe(({ syncing, target }) => {
        if (!syncing) setLeftOut(target ? countUnreadable() : 0)
      })
      stop = () => {
        unmount()
        leave()
      }
    }
    show().catch(() => {
      if (!active) return
      setFailed(true)
      setOpen(false)
    })
    return () => {
      active = false
      stop()
    }
  }, [open])

  return (
    <>
      <p>
        Nothing leaves this device unless you set up a storage of your own: GitHub, GitLab,
        Codeberg, S3, WebDAV, or a folder of yours, synced by Google Drive or iCloud for example.
        Your pages are then encrypted first, and your other devices can share them.
      </p>
      {!open && (
        <Button
          size="sm"
          className="mt-3"
          onClick={() => {
            setFailed(false)
            setOpen(true)
          }}
        >
          Set up your storage
        </Button>
      )}
      {failed && (
        <p role="alert" className="mt-2 text-danger">
          This part of Nook could not be loaded. Check the connection, or reload the page.
        </p>
      )}
      {leftOut > 0 && (
        <p role="status" className="mt-2 text-warning">
          {leftOut} page(s) or file(s) of this device cannot be read, so they are left out of the
          sync.
        </p>
      )}
      {open && (
        <p className="mt-2 text-xs text-ink-faint">
          The setup code is all it takes to read the copy: keep it like a passphrase. The passphrase
          of this notebook is for this device only.
        </p>
      )}
      <div ref={parent} className="mt-3 empty:hidden" />
    </>
  )
}
