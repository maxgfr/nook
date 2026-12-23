import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import { addRow, newCollection } from '../../core/model/collection'
import { CollectionView } from './CollectionView'

let counter = 0
const empty = newCollection(() => `id-${++counter}`)
const [name, status] = empty.properties.map((property) => property.id)
const filled = addRow(empty, {
  id: 'row',
  cells: { [name as string]: 'Buy bread', [status as string]: 'Doing' },
})

describe('a database that can only be read', () => {
  it('shows its rows and its views', () => {
    const markup = renderToStaticMarkup(<CollectionView collection={filled} />)

    for (const text of ['Name', 'Status', 'Due', 'Buy bread', 'Doing', 'Board', 'Calendar']) {
      expect(markup).toContain(text)
    }
  })

  it('offers nothing that would change it', () => {
    const markup = renderToStaticMarkup(<CollectionView collection={filled} />)

    expect(markup).not.toMatch(/<input|<select|New row|New column|Delete/)
    expect(renderToStaticMarkup(<CollectionView collection={empty} />)).toContain('No rows.')
  })

  it('is still edited in place when it can be', () => {
    const markup = renderToStaticMarkup(
      <CollectionView collection={filled} onChange={() => undefined} />,
    )

    expect(markup).toContain('value="Buy bread"')
    expect(markup).toMatch(/New row/)
  })
})
