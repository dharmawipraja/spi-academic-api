import type { Kasir, KasirAccount } from '../src/lib/kasir.ts'

// Stands in for Kasir SPI in every test (test/setup.ts swaps it in for getKasir); off until a test sets configured.
export const fakeKasir = {
  accounts: [] as KasirAccount[],
  down: false,
  configured: false,
  calls: 0,
  reset() {
    this.accounts = []
    this.down = false
    this.configured = false
    this.calls = 0
  },
}

const norm = (nim: string) => nim.trim().toUpperCase()

export const fakeKasirClient: Kasir = {
  async all() {
    fakeKasir.calls++
    if (fakeKasir.down) throw new Error('Kasir tidak bisa dihubungi')
    // Like the real client: an empty list is a failure, so no sync test can clear everyone's figures through a path production never takes
    if (!fakeKasir.accounts.length) throw new Error('Kasir tidak bisa dihubungi')
    return fakeKasir.accounts
  },
  async find(nim) {
    fakeKasir.calls++
    if (fakeKasir.down) throw new Error('Kasir tidak bisa dihubungi')
    // Like the real client: a NIM listed twice is ambiguous
    const found = fakeKasir.accounts.filter((a) => norm(a.nim) === norm(nim))
    return found.length > 1 ? 'ambiguous' : found[0] ?? null
  },
}
