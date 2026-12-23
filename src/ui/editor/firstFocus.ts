import type { Doc } from '../../core/model/types'
import { isCollection } from '../../core/model/collection'

/**
 * Where the caret goes when a page opens.
 *
 * A page that was just created is there to be written in: without a caret, the
 * first words went nowhere. Its name comes first when it has none, its text
 * when it was created with one (a daily note, a wikilink, a search). A page
 * that already holds something is being read, so nothing is taken from the
 * reader, nor does a phone raise its keyboard.
 */
export function firstFocus({
  title,
  content,
}: Pick<Doc, 'title' | 'content'>): 'title' | 'text' | null {
  const untouched = Array.isArray(content) && content.length === 0
  if (title === '') {
    return untouched || (isCollection(content) && content.rows.length === 0) ? 'title' : null
  }
  return untouched ? 'text' : null
}
