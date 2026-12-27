/**
 * The notebook on the reader's own storage (localkeep, on a GitHub repository in memory). What must hold: no page is
 * ever lost, nothing is asked of the network while the sync is off, and nothing readable leaves the device.
 */
import { readFileSync } from 'node:fs'
import { expect, test, type Browser, type Page } from '@playwright/test'
import {
  connectGithub,
  copySetupCode,
  dumpStorage,
  enterSetupCode,
  eraseBrowserData,
  expectConnected,
  fakeGithub,
  panel,
  requestsOutside,
  serveGithub,
  syncNow,
  type FakeGithub,
} from './fake-github'

// A service worker hides the requests from the fake
test.use({ serviceWorkers: 'block' })

const FILE = 'localkeep/nook.lk'
const PASSPHRASE = 'correct horse battery'
const SECRETS = /Trip to Porto|Train at ten|Budget|Reading list|Disquiet|ticket\.png/

type Block = { id: string; type: string; content?: { text?: string }[] }
type Exported = {
  docs: {
    id: string
    parentId: string | null
    title: string
    updatedAt: string
    content: unknown
    history?: unknown[]
  }[]
  blobs: { id: string; name: string; bytes: number[] }[]
}

/** What the version on `main` stored, and what it showed of it: written by its own code. */
const saved = JSON.parse(readFileSync('e2e/fixtures/vaults-0.4.6.json', 'utf8')) as Record<
  'device' | 'passphrase',
  Record<string, [string, unknown][]>
> & { opened: Exported }

/** The notebook of a reader of the version before localkeep, in this browser. */
async function openOldVault(page: Page, kind: 'device' | 'passphrase' = 'device') {
  // A page of the origin that is not the app
  await page.goto('/robots.txt')
  await page.evaluate(
    (stores) =>
      new Promise<void>((resolve, reject) => {
        const revive = (value: unknown): unknown => {
          if (Array.isArray(value)) return value.map(revive)
          if (typeof value !== 'object' || value === null) return value
          if ('$bytes' in value)
            return Uint8Array.from(atob(String(value.$bytes)), (char) => char.charCodeAt(0))
          return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, revive(v)]))
        }
        const request = indexedDB.open('nook', 2)
        request.addEventListener('upgradeneeded', () => {
          for (const [name, rows] of Object.entries(stores)) {
            const store = request.result.createObjectStore(name)
            for (const [key, value] of rows) store.put(revive(value), key)
          }
        })
        request.addEventListener('success', () => {
          request.result.close()
          resolve()
        })
        request.addEventListener('error', () => reject(request.error))
      }),
    saved[kind],
  )
  await page.goto('/')
}

async function unlock(page: Page, passphrase = PASSPHRASE) {
  await page.getByLabel('Passphrase').fill(passphrase)
  await page.getByRole('button', { name: 'Unlock' }).click()
  await expect(page.getByRole('button', { name: 'Settings' })).toBeVisible()
}

const settings = (page: Page) => page.getByRole('dialog', { name: 'Settings' })

async function openSettings(page: Page) {
  if (!(await settings(page).isVisible()))
    await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(settings(page)).toBeVisible()
}

async function closeSettings(page: Page) {
  if (await settings(page).isVisible())
    await settings(page).getByRole('button', { name: 'Close', exact: true }).click()
  await expect(settings(page)).toBeHidden()
}

async function openPanel(page: Page) {
  await openSettings(page)
  const open = page.getByRole('button', { name: 'Set up your storage' })
  await expect(open.or(panel(page))).toBeVisible()
  if (await open.isVisible()) await open.click()
  await expect(panel(page)).toBeVisible()
}

async function sync(page: Page) {
  await openPanel(page)
  await syncNow(page)
  await expect(panel(page).getByRole('alert')).toBeEmpty()
  await closeSettings(page)
}

async function connect(page: Page) {
  await openPanel(page)
  await connectGithub(page)
  await expectConnected(page)
}

/** A device of its own: another browser profile that reaches the same storage. */
async function device(browser: Browser) {
  const context = await browser.newContext({
    baseURL: test.info().project.use.baseURL!,
    viewport: { width: 390, height: 844 },
    serviceWorkers: 'block',
  })
  await serveGithub(context, github)
  return context.newPage()
}

async function useCode(page: Page, code: string) {
  await openPanel(page)
  await enterSetupCode(page, code)
  await expectConnected(page)
  await closeSettings(page)
}

/** Another device, with the notebook of `page`. */
async function secondDevice(browser: Browser, page: Page) {
  await openPanel(page)
  const code = await copySetupCode(page)
  await closeSettings(page)
  const phone = await device(browser)
  await phone.goto('/')
  await useCode(phone, code)
  return phone
}

/** The notebook as its own export has it. */
async function exported(page: Page): Promise<{ file: Buffer; data: Exported }> {
  await openSettings(page)
  const download = page.waitForEvent('download')
  await page.getByRole('button', { name: 'Export everything' }).click()
  const file = readFileSync(await (await download).path())
  await closeSettings(page)
  return { file, data: JSON.parse(file.toString()) as Exported }
}

const byId = <T extends { id: string }>(list: readonly T[]) =>
  list.toSorted((a, b) => a.id.localeCompare(b.id))

const titles = async (page: Page) =>
  (await exported(page)).data.docs.map(({ title }) => title).toSorted()

async function textOf(page: Page, title: string) {
  const { docs } = (await exported(page)).data
  return JSON.stringify(docs.find((doc) => doc.title === title)?.content)
}

/** The list of pages, with every branch open. */
async function openList(page: Page) {
  await page.getByRole('button', { name: 'Pages', exact: true }).first().click()
  const list = page.getByRole('navigation', { name: 'Pages' })
  // It slides in
  await expect(list.getByLabel('Close the page list')).toBeInViewport({ ratio: 1 })
  while (await list.getByRole('button', { name: 'Expand' }).first().isVisible())
    await list.getByRole('button', { name: 'Expand' }).first().click()
  return list
}

async function openPage(page: Page, title: string) {
  const list = await openList(page)
  await list.getByRole('button', { name: title, exact: true }).click()
  await expect(page.getByLabel('Page title')).toHaveValue(title)
}

const editor = (page: Page) => page.locator('.bn-editor[contenteditable=true]')

/** Types at the end of the paragraph that holds `line`. */
async function typeAfter(page: Page, line: string, text: string) {
  const paragraph = editor(page).locator('[data-content-type=paragraph]', { hasText: line }).first()
  await paragraph.click()
  // A paragraph may take several lines on this screen: the End key stops at the first.
  await paragraph.locator('.bn-inline-content').evaluate((element) => {
    getSelection()!.selectAllChildren(element)
    getSelection()!.collapseToEnd()
  })
  await page.waitForTimeout(100)
  await page.keyboard.type(text)
}

const stored = (page: Page) => expect(page.getByText(/^Saved$/).first()).toBeVisible()

async function newPage(page: Page, title: string, text: string) {
  const list = await openList(page)
  await list.getByLabel('New page').click()
  if (await list.isVisible()) await list.getByLabel('Close the page list').click()
  await expect(page.getByLabel('Page title')).toHaveValue('')
  await page.getByLabel('Page title').fill(title)
  await editor(page).click()
  await page.keyboard.type(text)
}

async function deletePage(page: Page, title: string, said = 'and on your other devices') {
  const list = await openList(page)
  await list.getByRole('button', { name: `Delete “${title}”` }).click({ force: true })
  const asked = page.getByRole('dialog').filter({ hasText: 'Delete this page?' })
  await expect(asked).toContainText(said)
  await asked.getByRole('button', { name: 'Delete' }).click()
  await expect(list.getByRole('button', { name: title, exact: true })).toHaveCount(0)
  await list.getByLabel('Close the page list').click()
}

const databases = (page: Page) =>
  page.evaluate(async () => (await indexedDB.databases()).map((db) => db.name).toSorted())

let github: FakeGithub
test.beforeEach(async ({ context }) => {
  github = fakeGithub()
  await serveGithub(context, github)
})

test('off, a page deleted in another tab gives way to the last one, also when opened by its address', async ({
  page,
}) => {
  await openOldVault(page)
  await openPage(page, 'Trip to Porto')
  await page.reload()
  await expect(editor(page)).toContainText('Train at ten')
  const other = await page.context().newPage()
  await other.goto('/')
  await deletePage(other, 'Trip to Porto', 'will be deleted permanently')
  await expect(page.getByLabel('Page title')).toHaveValue('Reading list')
})

test('off, nothing is asked of the network nor loaded, Settings and its panel included', async ({
  page,
  context,
  baseURL,
}) => {
  const outside = requestsOutside(context, baseURL!)
  const loaded: string[] = []
  context.on('request', (request) => loaded.push(request.url()))
  await openOldVault(page)
  await newPage(page, 'Groceries', 'bread')
  await stored(page)
  await page.reload()
  await openSettings(page)
  await expect(page.getByRole('button', { name: 'Set up your storage' })).toBeVisible()
  expect(loaded.filter((url) => /localkeep|\/sync-|\/remote-|\/disk-/.test(url))).toEqual([])
  expect(await databases(page)).toEqual(['nook'])

  await page.getByRole('button', { name: 'Set up your storage' }).click()
  await expect(panel(page).getByText(/^Off\./)).toBeVisible()
  await closeSettings(page)
  await newPage(page, 'Garden', 'water the lemon tree')
  await stored(page)
  await page.waitForTimeout(500)
  expect(page.frames()).toHaveLength(1)
  expect(outside).toEqual([])
})

for (const kind of ['device', 'passphrase'] as const)
  test(`a notebook of the version before (${kind}) opens, and nothing changes in it`, async ({
    page,
  }) => {
    await openOldVault(page, kind)
    const before = await dumpStorage(page)
    if (kind === 'passphrase') await unlock(page)
    // The page written last
    await expect(page.getByLabel('Page title')).toHaveValue('Reading list')
    await openPage(page, 'Trip to Porto')
    await expect(editor(page)).toContainText('Train at ten')
    await expect(editor(page).locator('img')).toBeVisible()
    await page.reload()
    if (kind === 'passphrase') await unlock(page)
    await expect(editor(page)).toContainText('Hotel near the river')
    expect(await dumpStorage(page)).toBe(before)
    const { data } = await exported(page)
    if (kind === 'device') {
      expect(byId(data.docs)).toEqual(byId(saved.opened.docs))
      expect(data.blobs).toEqual(saved.opened.blobs)
    } else {
      // The same notebook made once more: under other identifiers
      expect(data.docs).toHaveLength(3)
      expect(data.blobs.map(({ bytes }) => bytes)).toEqual(
        saved.opened.blobs.map(({ bytes }) => bytes),
      )
    }
  })

test('erased with the browser’s data, the notebook comes back whole with the setup code', async ({
  page,
}) => {
  await openOldVault(page)
  await connect(page)
  const code = await copySetupCode(page)

  await page.goto('/robots.txt')
  await eraseBrowserData(page)
  await page.goto('/')
  await expect(page.getByText('No page open')).toBeVisible()
  await useCode(page, code)
  const { data } = await exported(page)
  expect(byId(data.docs)).toEqual(byId(saved.opened.docs))
  expect(data.blobs).toEqual(saved.opened.blobs)
  await openPage(page, 'Trip to Porto')
  await expect(editor(page).locator('img')).toBeVisible()

  // It goes on by itself after a reload, Settings never opened: a minute after the last sync at most
  test.setTimeout(150_000)
  await page.reload()
  const { sha } = github.files.get(FILE)!
  await typeAfter(page, 'Train at ten', ', platform 3')
  await expect.poll(() => github.files.get(FILE)!.sha, { timeout: 90_000 }).not.toBe(sha)
})

test('two devices that wrote in the same page keep both texts, or set one aside', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)

  // Two paragraphs: both stay
  await openPage(page, 'Trip to Porto')
  await openPage(phone, 'Trip to Porto')
  await typeAfter(page, 'Train at ten', ', platform 3')
  await typeAfter(phone, 'Hotel near', ', room 12')
  await sync(page)
  await sync(phone)
  await sync(page)
  for (const p of [page, phone]) {
    await expect(editor(p)).toContainText('Train at ten, platform 3')
    await expect(editor(p)).toContainText(', room 12')
  }
  // Shown as the other device left it, and typed in again: nothing is undone
  await typeAfter(page, 'platform 3', ', car 7')
  await sync(page)
  await sync(phone)
  for (const p of [page, phone]) {
    const text = await textOf(p, 'Trip to Porto')
    expect(text).toContain('Train at ten, platform 3, car 7')
    expect(text).toContain(', room 12')
  }

  // The same one: the last edit shows, the other can be put back
  await typeAfter(page, 'car 7', ' from the computer')
  await stored(page)
  await page.waitForTimeout(1000)
  await typeAfter(phone, 'car 7', ' from the phone')
  await sync(page)
  await sync(phone)
  await sync(page)
  for (const p of [page, phone]) await expect(editor(p)).toContainText('car 7 from the phone')
  await openPanel(page)
  await panel(page)
    .getByRole('button', { name: /^Put back Trip to Porto/ })
    .first()
    .click()
  await expect(panel(page).getByRole('status')).toContainText('Put back')
  await closeSettings(page)
  await expect(editor(page)).toContainText('car 7 from the computer')
  await sync(page)
  await sync(phone)
  await expect(editor(phone)).toContainText('car 7 from the computer')
  await phone.context().close()
})

test('what comes while a page is being typed in neither closes it nor takes anything from it', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await openPage(phone, 'Trip to Porto')
  await typeAfter(phone, 'Hotel near', ', room 12')
  await sync(phone)

  // Another window of this device syncs, while this one is being typed in
  const other = await page.context().newPage()
  await other.goto('/')
  await openPage(page, 'Trip to Porto')
  await typeAfter(page, 'Train at ten', ', platform')
  const syncing = sync(other)
  for (const char of ' 3 at the far end of the station') {
    await page.keyboard.type(char)
    await page.waitForTimeout(60)
  }
  await syncing
  await expect(editor(page)).toContainText(', room 12')
  // The caret stays where it was, in the page as it is now
  await page.keyboard.type(', car 7')
  await sync(page)
  await sync(phone)
  for (const p of [page, phone]) {
    const text = await textOf(p, 'Trip to Porto')
    expect(text).toContain('Train at ten, platform 3 at the far end of the station, car 7')
    expect(text).toContain(', room 12')
  }

  // The same in the title, and around a database
  await openPage(page, 'Reading list')
  await page.getByRole('button', { name: 'New column' }).click()
  await page.getByLabel('Name of the new column').fill('Aut')
  await openPage(phone, 'Reading list')
  await phone.getByRole('textbox', { name: 'Name', exact: true }).first().fill('The Maias')
  await sync(phone)
  await sync(other)
  await expect(page.getByRole('textbox', { name: 'Name', exact: true }).first()).toHaveValue(
    'The Maias',
  )
  await expect(page.getByLabel('Name of the new column')).toBeFocused()
  await page.keyboard.type('hor')
  await expect(page.getByLabel('Name of the new column')).toHaveValue('Author')
  await phone.context().close()
})

test('a page deleted elsewhere while it is shown: the screen says so, and it can be put back', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await openPage(page, 'Trip to Porto')
  // Opened again by its own address
  await page.reload()
  await expect(editor(page)).toContainText('Train at ten')

  // Its child goes with it, and the picture nobody shows any more stays out of the way
  await deletePage(phone, 'Trip to Porto')
  await sync(phone)
  await sync(page)
  await expect(page.getByText(/The page you were on was deleted/)).toBeVisible()
  expect(await titles(page)).toEqual(['Reading list'])
  expect(await titles(phone)).toEqual(['Reading list'])

  await openPanel(page)
  await panel(page)
    .getByRole('button', { name: /^Put back Before a sync/ })
    .first()
    .click()
  await expect(panel(page).getByRole('status')).toContainText('Put back')
  await closeSettings(page)
  await openPage(page, 'Trip to Porto')
  await expect(editor(page)).toContainText('Train at ten')
  await expect(editor(page).locator('img')).toBeVisible()
  await sync(page)
  await sync(phone)
  expect(await titles(phone)).toEqual(['Budget', 'Reading list', 'Trip to Porto'])
  await phone.context().close()
})

test('a page deleted elsewhere while it is typed in stays, with what is typed', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  // A window syncs as it opens: before the page is deleted
  const other = await page.context().newPage()
  await other.goto('/')
  await openPage(page, 'Trip to Porto')
  await deletePage(phone, 'Trip to Porto')
  await sync(phone)
  await typeAfter(page, 'Train at ten', ', platform')
  const progress = { over: false }
  const syncing = sync(other).finally(() => (progress.over = true))
  // Never a pause long enough for it to be saved
  while (!progress.over) {
    await page.keyboard.type('.')
    await page.waitForTimeout(100)
  }
  await syncing
  await page.keyboard.type(' 3')
  await expect(editor(page)).toContainText(/Train at ten, platform\.+ 3/)
  await stored(page)
  await page.keyboard.type(', car 7')
  await sync(page)
  await sync(phone)
  for (const p of [page, phone]) {
    expect(await textOf(p, 'Trip to Porto')).toMatch(/Train at ten, platform\.+ 3, car 7/)
    expect((await exported(p)).data.blobs.map(({ name }) => name)).toEqual(['ticket.png'])
  }
  await phone.context().close()
})

test('a version set aside comes back with its picture, after the page was deleted', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  for (const p of [page, phone]) await openPage(p, 'Trip to Porto')
  await typeAfter(page, 'Train at ten', ' from the computer')
  await typeAfter(phone, 'Train at ten', ' from the phone')
  await sync(page)
  await sync(phone)
  await sync(page)
  await deletePage(page, 'Trip to Porto')
  await sync(page)
  await sync(phone)
  expect(await titles(phone)).toEqual(['Reading list'])
  await openPanel(page)
  await panel(page)
    .getByRole('button', { name: /^Put back Trip to Porto/ })
    .first()
    .click()
  await expect(panel(page).getByRole('status')).toContainText('Put back')
  await closeSettings(page)
  await sync(page)
  await sync(phone)
  for (const p of [page, phone]) {
    await openPage(p, 'Trip to Porto')
    await expect(editor(p).locator('img')).toBeVisible()
    expect((await exported(p)).data.blobs.map(({ name }) => name)).toEqual(['ticket.png'])
  }
  await phone.context().close()
})

test('a page that comes back brings its picture when the sync is a manual one', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await openPanel(page)
  await panel(page).getByRole('switch').click()
  await closeSettings(page)
  await deletePage(page, 'Trip to Porto')
  await openPage(phone, 'Trip to Porto')
  await phone.getByLabel('Page title').fill('Porto')
  await sync(phone)
  await sync(page)
  await expect
    .poll(async () => (await exported(page)).data.blobs.map(({ name }) => name))
    .toEqual(['ticket.png'])
  await phone.context().close()
})

test('a page deleted here and renamed there comes back with its picture', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await deletePage(page, 'Trip to Porto')
  await openPage(phone, 'Trip to Porto')
  await phone.getByLabel('Page title').fill('Porto')
  await sync(phone)
  await sync(page)
  // Before the phone syncs again: it may never do
  const tablet = await secondDevice(browser, page)
  for (const p of [page, tablet])
    await expect
      .poll(async () => (await exported(p)).data.blobs.map(({ name }) => name), { timeout: 60_000 })
      .toEqual(['ticket.png'])
  await openPage(tablet, 'Porto')
  await expect(editor(tablet).locator('img')).toBeVisible()
  await phone.context().close()
  await tablet.context().close()
})

test('a page put back on one device replaces what the editor of the other shows', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await openPage(page, 'Trip to Porto')
  await typeAfter(page, 'Train at ten', ', platform 3')
  await sync(page)
  await sync(phone)
  await openPanel(phone)
  await panel(phone)
    .getByRole('button', { name: /^Put back Before a sync/ })
    .first()
    .click()
  await expect(panel(phone).getByRole('status')).toContainText('Put back')
  await closeSettings(phone)
  await sync(phone)
  await sync(page)
  await expect(editor(page)).toContainText('Train at ten')
  await expect(editor(page)).not.toContainText('platform 3')
  await phone.context().close()
})

test('a page is shared as it was when it was decided to share it', async ({ page }) => {
  await openOldVault(page)
  await openPage(page, 'Trip to Porto')
  await page.getByRole('button', { name: /^Share/ }).click()
  const dialog = page.getByRole('dialog', { name: 'Share this page' })
  await expect(dialog).toBeVisible()

  const other = await page.context().newPage()
  await other.setViewportSize(page.viewportSize()!)
  await other.goto('/')
  await openPage(other, 'Trip to Porto')
  await typeAfter(other, 'Hotel near', ', code 4711')
  await stored(other)
  await expect(editor(page)).toContainText('code 4711')

  await dialog.getByRole('button', { name: 'Prepare it unencrypted' }).click()
  await other.goto(await dialog.getByLabel('The share link').inputValue())
  await other.getByRole('button', { name: 'Read it' }).click()
  await expect(other.getByText('Train at ten')).toBeVisible()
  await expect(other.getByText('code 4711')).toHaveCount(0)
})

test('settings of the sync that no longer open are not forgotten unasked', async ({ page }) => {
  await openOldVault(page)
  await connect(page)
  const code = await copySetupCode(page)
  // What a window of the version before leaves when it changes the passphrase
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open('nook')
        request.addEventListener('success', () => {
          const change = request.result.transaction('meta', 'readwrite')
          const store = change.objectStore('meta')
          const read = store.get('syncKey')
          read.addEventListener('success', () => {
            const envelope = read.result as { ct: Uint8Array }
            store.put({ ...envelope, ct: envelope.ct.toReversed() }, 'syncKey')
          })
          change.addEventListener('complete', () => {
            request.result.close()
            resolve()
          })
        })
      }),
  )
  await page.reload()
  await openPage(page, 'Budget')
  await typeAfter(page, 'See', ' the tickets')
  await stored(page)
  expect(await databases(page)).toContain('localkeep:nook')
  await openSettings(page)
  const alert = page.getByRole('alert').filter({ hasText: 'The sync has stopped' })
  await expect(alert).toBeVisible()
  await expect(panel(page)).toHaveCount(0)
  await alert.getByRole('button', { name: 'Forget them and start again' }).click()
  await expect(panel(page).getByText(/^Off\./)).toBeVisible()
  await expect(alert).toHaveCount(0)
  await useCode(page, code)
  expect(await textOf(page, 'Budget')).toContain('the tickets')
})

test('a page deleted here and written in there is kept, with what was written', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await deletePage(page, 'Trip to Porto')
  await openPage(phone, 'Budget')
  await typeAfter(phone, 'See', ' and the tickets')
  await sync(page)
  await sync(phone)
  await sync(page)
  for (const p of [page, phone]) {
    // Its parent is gone: it is in sight at the top of the list
    expect(await titles(p)).toEqual(['Budget', 'Reading list'])
    expect(await textOf(p, 'Budget')).toContain('and the tickets')
    const { docs } = (await exported(p)).data
    expect(docs.find(({ title }) => title === 'Budget')!.parentId).toBeNull()
  }
  await phone.context().close()
})

test('a page only read is not an edit: deleted elsewhere, it stays deleted', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  const { sha } = github.files.get(FILE)!
  for (const title of ['Trip to Porto', 'Budget', 'Reading list']) await openPage(phone, title)
  await phone.waitForTimeout(1000)
  await sync(phone)
  expect(github.files.get(FILE)!.sha).toBe(sha)
  await deletePage(page, 'Budget')
  await sync(page)
  await openPage(phone, 'Trip to Porto')
  await sync(phone)
  await sync(page)
  for (const p of [page, phone]) expect(await titles(p)).toEqual(['Reading list', 'Trip to Porto'])
  await phone.context().close()
})

test('rows of one database filled in on two devices are all there', async ({ page, browser }) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  for (const [p, name] of [
    [page, 'The Maias'],
    [phone, 'Blindness'],
  ] as const) {
    await openPage(p, 'Reading list')
    await p.getByRole('button', { name: /new row|add a row/i }).click()
    await p.getByRole('textbox', { name: 'Name' }).last().fill(name)
    await p.keyboard.press('Tab')
  }
  await sync(page)
  await sync(phone)
  await sync(page)
  for (const p of [page, phone]) {
    const text = await textOf(p, 'Reading list')
    for (const name of ['Book of Disquiet', 'The Maias', 'Blindness']) expect(text).toContain(name)
  }
  await phone.context().close()
})

test('a file imported while connected adds its pages, and undoes nothing', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  const { file } = await exported(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await openPage(page, 'Trip to Porto')
  await typeAfter(page, 'Train at ten', ', platform 3')
  await sync(page)
  await openSettings(page)
  await page
    .getByLabel('Import a file')
    .setInputFiles({ name: 'nook.json', mimeType: 'application/json', buffer: file })
  await expect(page.getByText('3 page(s) imported.')).toBeVisible()
  await sync(page)
  await sync(phone)
  for (const p of [page, phone]) {
    const { docs } = (await exported(p)).data
    expect(docs).toHaveLength(6)
    const trips = docs.filter(({ title }) => title.startsWith('Trip to Porto'))
    expect(
      trips.filter(({ content }) => JSON.stringify(content).includes('platform 3')),
    ).toHaveLength(1)
    expect(trips.map((trip) => (trip.content as Block[]).length)).toEqual([4, 4])
  }
  await phone.context().close()
})

test('two notebooks that existed before become one', async ({ page, browser }) => {
  await openOldVault(page)
  await connect(page)
  const code = await copySetupCode(page)
  const phone = await device(browser)
  await phone.goto('/')
  await phone.getByRole('button', { name: 'New page' }).last().click()
  await phone.getByLabel('Page title').fill('Groceries')
  await editor(phone).click()
  await phone.keyboard.type('bread')
  await stored(phone)
  await useCode(phone, code)
  await sync(phone)
  await closeSettings(page)
  await sync(page)
  for (const p of [page, phone]) {
    expect(await titles(p)).toEqual(['Budget', 'Groceries', 'Reading list', 'Trip to Porto'])
    expect(await textOf(p, 'Groceries')).toContain('bread')
  }
  await phone.context().close()
})

test('under a passphrase: nothing readable is sent or kept, and locking stops the sync', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000)
  await openOldVault(page, 'passphrase')
  await unlock(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  // A conflict and its copy
  await openPage(page, 'Trip to Porto')
  await openPage(phone, 'Trip to Porto')
  await typeAfter(phone, 'Train at ten', ' from the phone')
  await typeAfter(page, 'Train at ten', ' from the computer')
  await sync(phone)
  await sync(page)
  await openPanel(page)
  await expect(
    panel(page)
      .getByRole('button', { name: /^Put back Trip/ })
      .first(),
  ).toBeVisible()
  const code = await copySetupCode(page)
  expect(await databases(page)).toEqual(['localkeep:nook', 'nook'])
  const kept = await dumpStorage(page)
  expect(kept).not.toMatch(SECRETS)
  // Nor what opens the storage
  expect(kept).not.toContain('me/data')
  expect(kept).not.toContain(code)
  expect(github.files.get(FILE)!.bytes.toString('latin1')).not.toMatch(SECRETS)

  // Locked: no request, whatever happens elsewhere; unlocked, it goes on
  await page.getByRole('button', { name: 'Lock now' }).click()
  await expect(page.getByLabel('Passphrase')).toBeVisible()
  await openPage(phone, 'Reading list')
  await phone.getByLabel('Page title').fill('Books')
  await sync(phone)
  const calls = github.calls.length
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await page.waitForTimeout(1000)
  expect(github.calls).toHaveLength(calls)
  await unlock(page)
  await expect.poll(() => titles(page)).toEqual(['Books', 'Budget', 'Trip to Porto'])

  // Another protection changes nothing to it
  await openSettings(page)
  await page.getByRole('button', { name: 'Remove the passphrase' }).click()
  await expect(page.getByText(/^Passphrase removed/)).toBeVisible()
  await closeSettings(page)
  await page.reload()
  await openPanel(page)
  await expectConnected(page)
  await closeSettings(page)
  const { sha } = github.files.get(FILE)!
  await sync(page)
  expect(github.files.get(FILE)!.sha).toBe(sha)
  await phone.context().close()
})

test('erasing everything forgets the storage first, and leaves the copy there', async ({
  page,
}) => {
  await openOldVault(page)
  await connect(page)
  const code = await copySetupCode(page)
  await page.getByLabel('Type ERASE to confirm').fill('ERASE')
  await page.getByRole('button', { name: 'Erase everything' }).click()
  await expect(page.getByText(/^Nothing left:/)).toBeVisible()
  expect(await databases(page)).toEqual([])
  expect(await page.evaluate(() => Object.keys(localStorage))).toEqual([])
  const calls = github.calls.length
  await page.reload()
  await expect(page.getByText('No page open')).toBeVisible()
  await page.waitForTimeout(500)
  expect(github.calls).toHaveLength(calls)
  await openPanel(page)
  await expect(panel(page).getByText(/^Off\./)).toBeVisible()
  await closeSettings(page)
  await useCode(page, code)
  expect(await titles(page)).toEqual(['Budget', 'Reading list', 'Trip to Porto'])
})

test('a page that no longer opens here never replaces nor deletes the readable copy', async ({
  page,
  browser,
}) => {
  await openOldVault(page)
  await connect(page)
  const phone = await secondDevice(browser, page)
  await phone.evaluate(
    (id) =>
      new Promise<void>((resolve) => {
        const request = indexedDB.open('nook')
        request.addEventListener('success', () => {
          const change = request.result.transaction('docs', 'readwrite')
          const store = change.objectStore('docs')
          const read = store.get(id)
          read.addEventListener('success', () => {
            const envelope = read.result as { ct: Uint8Array }
            store.put({ ...envelope, ct: envelope.ct.slice(0, 40) }, id)
          })
          change.addEventListener('complete', () => {
            request.result.close()
            resolve()
          })
        })
      }),
    saved.opened.docs.find(({ title }) => title === 'Budget')!.id,
  )
  await phone.goto('/robots.txt')
  await phone.goto('/')
  await openPanel(phone)
  await syncNow(phone)
  const warning = phone.getByText(/^1 page\(s\) or file\(s\) of this device cannot be read/)
  await expect(warning).toBeVisible()
  await closeSettings(phone)
  await openSettings(phone)
  await expect(warning).toBeVisible()
  await sync(page)
  expect(await textOf(page, 'Budget')).toContain('See [[Trip to Porto]]')
  await phone.context().close()
})
