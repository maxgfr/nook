/**
 * Where pasted Markdown goes, given the block the caret is in.
 *
 * It used to take the place of that block, whatever the block held: pasting a
 * list at the end of a paragraph erased the paragraph.
 *
 * - `as-text`: code and table cells take what is pasted literally.
 * - `replace`: an empty line gives way, so no blank one is left above.
 * - `after`: anything else keeps its words, and the paste follows.
 */
export type PasteTarget = 'as-text' | 'replace' | 'after'

export function markdownPasteTarget(block: {
  readonly type: string
  readonly content?: unknown
  readonly children?: readonly unknown[]
}): PasteTarget {
  if (block.type === 'codeBlock' || block.type === 'table') return 'as-text'
  const empty = Array.isArray(block.content) && block.content.length === 0
  return empty && (block.children?.length ?? 0) === 0 ? 'replace' : 'after'
}
