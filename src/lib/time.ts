// WITA is Asia/Makassar: UTC+8 all year with no DST, so a fixed offset is exact for that zone.
const WITA_OFFSET = '+08:00'
const DAY_MS = 24 * 60 * 60 * 1000

/** Start (00:00 WITA) of a `YYYY-MM-DD` day, as an instant. */
export const witaDayStart = (date: string): Date => new Date(`${date}T00:00:00${WITA_OFFSET}`)

/** Start of the day after a `YYYY-MM-DD` WITA day; use as an exclusive upper bound. */
export const witaNextDayStart = (date: string): Date => new Date(witaDayStart(date).getTime() + DAY_MS)
