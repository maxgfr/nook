import { expect, it } from 'vitest'
import { dailyNoteTitle, findDailyNote } from './daily'
import { EMPTY_INDEX, type DocSummary } from './types'

it('opens the same note on two devices that had each made one', () => {
  const day = new Date(2026, 11, 28, 9)
  const note = (id: string, createdAt: string): DocSummary => ({
    id,
    parentId: null,
    title: dailyNoteTitle(day),
    icon: null,
    createdAt,
    updatedAt: createdAt,
    order: 0,
  })
  const phone = note('p', '2026-12-28T07:00:00.000Z')
  const computer = note('c', '2026-12-28T08:00:00.000Z')
  for (const docs of [
    { c: computer, p: phone },
    { p: phone, c: computer },
  ])
    expect(findDailyNote({ ...EMPTY_INDEX, docs }, day)).toBe(phone)
  expect(findDailyNote({ ...EMPTY_INDEX, docs: { p: phone } }, new Date(2026, 11, 29))).toBe(
    undefined,
  )
})
