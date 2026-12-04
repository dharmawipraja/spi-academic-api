import type { Drive } from '../src/lib/google-drive.ts'

// Stands in for Google Drive in every test (test/setup.ts swaps it in for getDrive), recording what the code sent.
// Imports nothing from src at load: setup.ts loads this before a test file's own vi.mock (logger, passwords) applies.
export const fakeDrive = {
  uploads: [] as { id: string; name: string; bytes: Uint8Array }[],
  trashed: [] as string[],
  fail: null as null | 'unavailable' | 'not_configured',
  // getDrive() itself throws, as the real one does before a token is set
  notSetUp: false,
  // Runs during an upload, before it returns: lets a test change the database mid-upload
  onUpload: null as null | (() => Promise<void>),
  reset() {
    this.uploads = []
    this.trashed = []
    this.fail = null
    this.notSetUp = false
    this.onUpload = null
  },
}

export const fakeDriveClient: Drive = {
  async upload(file) {
    const { AppError } = await import('../src/lib/errors.ts')
    if (fakeDrive.fail === 'unavailable') throw new AppError(502, 'DRIVE_UNAVAILABLE', 'Google Drive tidak bisa dihubungi')
    if (fakeDrive.fail === 'not_configured') throw new AppError(503, 'DRIVE_NOT_CONFIGURED', 'Google Drive belum diatur')
    await fakeDrive.onUpload?.()
    const id = `drive-${fakeDrive.uploads.length + 1}`
    fakeDrive.uploads.push({ id, name: file.name, bytes: file.bytes })
    return { id, name: file.name }
  },
  async trash(id) {
    fakeDrive.trashed.push(id)
  },
  async download(id) {
    const file = fakeDrive.uploads.find((u) => u.id === id)
    if (!file) throw new Error(`no fake drive file ${id}`)
    return file.bytes
  },
  async ping() {},
  async folderUrl() {
    return 'https://drive.google.com/drive/folders/fake'
  },
}
