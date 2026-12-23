import { describe, expect, it } from 'vitest'
import { fileNameFrom } from './download'

const name = (title: string) => fileNameFrom(title, 'Untitled', '.md')

describe('naming a file after a page', () => {
  it('keeps letters of every alphabet', () => {
    expect(name('Été à Zürich')).toBe('Été-à-Zürich.md')
    expect(name('ملاحظات')).toBe('ملاحظات.md')
    expect(name('買い物リスト')).toBe('買い物リスト.md')
  })

  it('drops what a filesystem would read as something else', () => {
    expect(name('Recipe: soup/bread')).toBe('Recipe-soup-bread.md')
    expect(name('../../secret')).toBe('-..-secret.md')
  })

  it('falls back when nothing readable is left', () => {
    expect(name('   ')).toBe('Untitled.md')
    expect(name('🍓🍓')).toBe('Untitled.md')
  })

  it('stays short enough to be saved', () => {
    expect(new TextEncoder().encode(name('語'.repeat(500))).length).toBeLessThan(255)
  })
})
