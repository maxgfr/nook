import { describe, expect, it } from 'vitest'
import { parse } from './router'

describe('reading an address', () => {
  it('finds the page it names', () => {
    expect(parse('#/doc/abc')).toEqual({ kind: 'doc', id: 'abc' })
    expect(parse('#/read/payload')).toEqual({ kind: 'read', payload: 'payload' })
  })

  it('opens the notebook when the address is cut or empty', () => {
    expect(parse('#/doc/%E0%A4%A')).toEqual({ kind: 'home' })
    expect(parse('#/doc/')).toEqual({ kind: 'home' })
    expect(parse('')).toEqual({ kind: 'home' })
  })
})
