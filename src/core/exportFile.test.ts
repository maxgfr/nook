import { describe, expect, it } from 'vitest'
import { exportParts, parseExport } from './exportFile'
import type { VaultExport } from './vault'

const date = '2026-08-04T10:00:00.000Z'
const doc = {
  id: 'a',
  parentId: null,
  title: 'Été, "quoted" — 🍓',
  icon: null,
  createdAt: date,
  updatedAt: date,
  order: 0,
  content: [{ type: 'paragraph', text: 'body' }],
}
const blob = { id: 'b', name: 'photo.png', type: 'image/png', bytes: [0, 127, 255] }

const exported = (more: Partial<VaultExport> = {}): VaultExport => ({
  format: 'nook-export',
  version: 1,
  exportedAt: date,
  docs: [doc],
  blobs: [blob],
  ...more,
})

describe('the text of an export', () => {
  it.each([
    ['pages and files', exported()],
    ['several of each', exported({ docs: [doc, { ...doc, id: 'c' }], blobs: [blob, blob] })],
    ['an empty notebook', exported({ docs: [], blobs: [] })],
  ])('is the same JSON as ever for %s', (_what, data) => {
    expect(JSON.parse(exportParts(data).join(''))).toEqual(data)
  })

  it('spends one line on a picture rather than one per byte', () => {
    // The largest string a browser can build is about half a gigabyte, and
    // indenting every byte reached it with some forty megabytes of photos.
    const bytes = Array.from({ length: 1000 }, () => 200)
    const parts = exportParts(exported({ blobs: [{ ...blob, bytes }] }))

    expect(parts.find((part) => part.includes('photo.png'))?.length).toBeLessThan(4200)
  })

  it('comes back as it was', () => {
    expect(parseExport(exportParts(exported()).join(''))).toEqual(exported())
  })

  it('says what is wrong with a file cut short', () => {
    const half = exportParts(exported()).join('').slice(0, 120)
    expect(() => parseExport(half)).toThrow(/not a Nook export, or only a part/)
  })

  it('keeps both of two pages that carry the same identifier', () => {
    const other = { ...doc, title: 'Another page', content: [{ type: 'paragraph', text: 'other' }] }
    const back = parseExport(JSON.stringify(exported({ docs: [doc, other, doc] }))).docs

    expect(back.map(({ title }) => title)).toEqual([doc.title, 'Another page'])
    expect(back[0]?.id).toBe('a')
    expect(back[1]?.id).not.toBe('a')
    expect(back[1]?.content).toEqual(other.content)
  })

  it('leaves out a file whose bytes are not bytes', () => {
    const text = JSON.stringify(exported({ blobs: [blob, { ...blob, id: 'x', bytes: [300] }] }))
    expect(parseExport(text).blobs?.map(({ id }) => id)).toEqual(['b'])
  })
})
