import { describe, expect, it } from 'vitest'
import { markdownPasteTarget } from './pasteTarget'

const words = [{ type: 'text', text: 'already written' }]

describe('where pasted Markdown goes', () => {
  it('leaves the words of the paragraph it is pasted into', () => {
    expect(markdownPasteTarget({ type: 'paragraph', content: words, children: [] })).toBe('after')
  })

  it('takes the place of an empty line', () => {
    expect(markdownPasteTarget({ type: 'paragraph', content: [], children: [] })).toBe('replace')
  })

  it('keeps the lines nested under an empty one', () => {
    const children = [{ type: 'paragraph', content: words }]
    expect(markdownPasteTarget({ type: 'paragraph', content: [], children })).toBe('after')
  })

  it('stays text inside code and tables', () => {
    expect(markdownPasteTarget({ type: 'codeBlock', content: words })).toBe('as-text')
    expect(markdownPasteTarget({ type: 'table', content: { rows: [] } })).toBe('as-text')
  })
})
