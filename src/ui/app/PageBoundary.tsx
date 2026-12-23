import { Component, type ReactNode } from 'react'
import { Button } from '../design/Button'

/**
 * Keeps one unreadable page from taking the whole application down.
 *
 * The notebook opens on the last page written in. Without this, a page the
 * editor cannot draw left a blank window at every start, with no way to reach
 * the other pages, or even the export.
 */
export class PageBoundary extends Component<
  { children: ReactNode; onLeave?: () => void },
  { error: Error | null }
> {
  override state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(cause: unknown): { error: Error } {
    return { error: cause instanceof Error ? cause : new Error(String(cause)) }
  }

  override render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children

    return (
      <div
        role="alert"
        className="flex h-full flex-1 flex-col items-center justify-center px-6 text-center"
      >
        <h1 className="text-md font-semibold tracking-tight">This page cannot be shown</h1>
        <p className="mt-2 max-w-md text-sm text-ink-muted">
          Nothing was deleted: what the page holds is still stored and is part of an export. The
          other pages open as usual.
        </p>
        <p className="mt-2 max-w-md text-xs break-words text-ink-faint">{error.message}</p>
        {this.props.onLeave && (
          <Button className="mt-4" onClick={this.props.onLeave}>
            Back to my notebook
          </Button>
        )}
      </div>
    )
  }
}
