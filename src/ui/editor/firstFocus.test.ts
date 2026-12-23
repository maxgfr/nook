import { describe, expect, it } from 'vitest'
import { addRow, newCollection } from '../../core/model/collection'
import type { JsonValue } from '../../core/model/types'
import { firstFocus } from './firstFocus'

let counter = 0
const database = newCollection(() => `id-${++counter}`)
const asContent = (value: unknown) => value as JsonValue

describe('where the caret goes when a page opens', () => {
  it('waits in the title of a page that was just created', () => {
    expect(firstFocus({ title: '', content: [] })).toBe('title')
    expect(firstFocus({ title: '', content: asContent(database) })).toBe('title')
  })

  it('waits in the text of a page created with its title', () => {
    expect(firstFocus({ title: 'Wednesday 23 December', content: [] })).toBe('text')
  })

  it('leaves a page that holds something alone', () => {
    const written = asContent([{ type: 'paragraph', content: 'Hello' }])
    const filled = asContent(addRow(database, { id: 'row', cells: {} }))
    expect(firstFocus({ title: '', content: written })).toBeNull()
    expect(firstFocus({ title: 'Trip', content: written })).toBeNull()
    expect(firstFocus({ title: '', content: filled })).toBeNull()
    expect(firstFocus({ title: 'Stock', content: asContent(database) })).toBeNull()
  })
})
