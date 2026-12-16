// Letters and grade points (spec 2026-12-06-template-spi §2), read from the nilai as printed: rounded half-up to 1 decimal

/** n rounded half-up to `digits` decimals; toPrecision first drops the binary float error (87.95 * 10 is 879.4999…) */
export const roundHalfUp = (n: number, digits: number): number => Math.round(Number((n * 10 ** digits).toPrecision(12))) / 10 ** digits

const LETTERS = [[91, 'A', 4], [88, 'A-', 3.75], [85, 'B+', 3.5], [80, 'B', 3]] as const

export function letterGrade(n: number): { angka: number; letter: 'A' | 'A-' | 'B+' | 'B' | 'B-'; points: number } {
  const angka = roundHalfUp(n, 1)
  const [, letter, points] = LETTERS.find(([min]) => angka >= min) ?? [0, 'B-', 2.75]
  return { angka, letter, points }
}
