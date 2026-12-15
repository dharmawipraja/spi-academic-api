// WITA is Asia/Makassar: UTC+8 all year with no DST, so a fixed offset is exact for that zone.
const WITA_OFFSET = '+08:00'
const DAY_MS = 24 * 60 * 60 * 1000

/** Start (00:00 WITA) of a `YYYY-MM-DD` day, as an instant. */
export const witaDayStart = (date: string): Date => new Date(`${date}T00:00:00${WITA_OFFSET}`)

/** Start of the day after a `YYYY-MM-DD` WITA day; use as an exclusive upper bound. */
export const witaNextDayStart = (date: string): Date => new Date(witaDayStart(date).getTime() + DAY_MS)

const WITA_DAY = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Makassar', year: 'numeric', month: '2-digit', day: '2-digit' })

/** The WITA calendar day of an instant, as `YYYY-MM-DD`. */
export const witaDate = (d: Date): string => WITA_DAY.format(d)

/** Year, month (1 to 12) and day of a YYYY-MM-DD day */
export const dayParts = (day: string): [number, number, number] => [Number(day.slice(0, 4)), Number(day.slice(5, 7)), Number(day.slice(8, 10))]

const WITA_TIME = new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Makassar', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })

/** The WITA time of day of an instant, as `HH:MM`. */
export const witaTime = (d: Date): string => WITA_TIME.format(d)

const TANGGAL = new Intl.DateTimeFormat('id-ID', { timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric' })

/** A `YYYY-MM-DD` day as staff read it in a message: "3 Mar 2026". */
export const formatTanggal = (date: string): string => TANGGAL.format(new Date(`${date}T00:00:00Z`))

const WAKTU = new Intl.DateTimeFormat('id-ID', { timeZone: 'Asia/Makassar', day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })

/** An instant as staff read it in a message, in WITA: "23 Nov 2026, 14.05". */
export const formatWaktu = (d: Date): string => WAKTU.format(d)
