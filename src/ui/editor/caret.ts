/** Where somebody is typing: a block, and how far into its text. */
export type Caret = { readonly block: string; readonly offset: number }

/** What this needs of the editor: its schema costs it its own types (see `schema.tsx`). */
type CaretEditor = {
  isFocused: () => boolean
  focus: () => void
  getTextCursorPosition: () => { block: { id: string } }
  getBlock: (id: string) => object | undefined
  setTextCursorPosition: (id: string, placement: 'start') => void
  prosemirrorState: { selection: { $head: { parentOffset: number } } }
  _tiptapEditor: {
    state: { selection: { $from: { pos: number; parent: { content: { size: number } } } } }
    commands: { setTextSelection: (position: number) => boolean }
  }
}

/** `null` when nobody is typing in it. */
export function readCaret(editor: CaretEditor): Caret | null {
  if (!editor.isFocused()) return null
  return {
    block: editor.getTextCursorPosition().block.id,
    offset: editor.prosemirrorState.selection.$head.parentOffset,
  }
}

/** Puts it back in another version of the page, unless its block went away. */
export function putCaret(editor: CaretEditor, { block, offset }: Caret): void {
  if (editor.getBlock(block)) {
    editor.setTextCursorPosition(block, 'start')
    // Its own positions stop at the start or the end of a block.
    // oxlint-disable-next-line no-underscore-dangle
    const { state, commands } = editor._tiptapEditor
    const { pos, parent } = state.selection.$from
    commands.setTextSelection(pos + Math.min(offset, parent.content.size))
  }
  editor.focus()
}
