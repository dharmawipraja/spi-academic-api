import type { Mail, Mailer } from '../src/lib/gmail.ts'

// Stands in for Gmail in every test (test/setup.ts swaps it in for getMailer), recording what the code sent.
export const fakeMail = {
  sent: [] as Mail[],
  fail: false,
  configured: true,
  reset() {
    this.sent = []
    this.fail = false
    this.configured = true
  },
}

export const fakeMailer: Mailer = {
  async send(mail) {
    if (fakeMail.fail) throw new Error('Gmail tidak bisa dihubungi')
    fakeMail.sent.push(mail)
  },
  async ping() {},
}
