/**
 * Work memory for the number crunching when a place opens: one block, handed out and taken back like a
 * stack. Made anew each time, its arrays came to 150 MB before the browser cleared any of them away,
 * right as everything else of the place was loading; on a phone that's what makes it reload the page.
 *
 *   const lent = lentSoFar();                       // in a function that needs some
 *   const w = lend('Float32Array', n);              // zeros, or a copy of another array
 *   giveBack(lent);                                 // before it returns; it must not return `w`
 *
 * Outside workMemory() (tests, single calls) the arrays are ordinary new ones. (Not a callback around
 * the function's body: Safari is much slower at loops over what an outer function holds.)
 */
let block: ArrayBuffer | null = null, used = 0;

type Kind = { Float32Array: Float32Array; Uint16Array: Uint16Array; Uint8Array: Uint8Array };
const KINDS = { Float32Array, Uint16Array, Uint8Array };

/** Run `job` with a block of this many bytes to work in; it's gone afterwards. */
export function workMemory<T>(bytes: number, job: () => T): T {
  block = new ArrayBuffer(bytes); used = 0;
  try { return job(); } finally { block = null; }
}
export const lentSoFar = (): number => used;
export const giveBack = (lent: number): void => { used = lent; };
export function lend<K extends keyof Kind>(kind: K, from: number | Kind[K]): Kind[K] {
  const Of = KINDS[kind], n = typeof from === 'number' ? from : from.length, bytes = n * Of.BYTES_PER_ELEMENT;
  if (!block || used + bytes > block.byteLength) return new Of(from as number) as Kind[K]; // (of zeros, or a copy)
  const a = new Of(block, used, n) as Kind[K];
  used += Math.ceil(bytes / 8) * 8;
  if (typeof from === 'number') a.fill(0); else a.set(from);
  return a;
}
