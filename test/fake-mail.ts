import type { Mail, Mailer } from '../src/lib/gmail.ts'

// Stands in for Gmail in every test (test/setup.ts swaps it in for getMailer), recording what the code sent.
export const fakeMail = {
  sent: [] as Mail[],
  fail: false,
  // A sign-in check that fails (a revoked token), while send still follows `fail`
  pingFails: false,
  // Runs before each send, so a test can change things mid-run
  beforeSend: null as null | ((mail: Mail) => Promise<void>),
  configured: true,
  reset() {
    this.sent = []
    this.fail = false
    this.pingFails = false
    this.beforeSend = null
    this.configured = true
  },
}

export const fakeMailer: Mailer = {
  async send(mail) {
    await fakeMail.beforeSend?.(mail)
    if (fakeMail.fail) throw new Error('Gmail tidak bisa dihubungi')
    fakeMail.sent.push(mail)
  },
  async ping() {
    if (fakeMail.pingFails) throw new Error('Gmail tidak bisa dihubungi')
  },
}
