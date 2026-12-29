// @ts-check

import { MAX_BUFFERED_BYTES } from "../config.js";

/**
 * A reserved portion of the process-wide download buffer. Releasing the same reservation twice is
 * harmless, which lets cancellation and the writer both clean up an interrupted request.
 *
 * @typedef {{ bytes: number, released: boolean }} Reservation
 */

/** @typedef {{ bytes: number, handed: boolean, resolve: (reservation: Reservation) => void }} Waiter */

/**
 * A cancellable FIFO byte budget shared by every download in this process.
 *
 * Reservations include both bytes still arriving from the CDN and bytes waiting to be written. A
 * waiter that is cancelled is removed from the queue; releasing a reservation drains waiters in
 * FIFO order. A waiter that does not fit blocks later waiters until space is available.
 */
export class MemoryBudget {
  /** @param {number} limit */
  constructor(limit) {
    if (!Number.isSafeInteger(limit) || limit <= 0) throw new RangeError("memory budget must be positive");
    this.limit = limit;
    this.reserved = 0;
    /** @type {Waiter[]} */
    this.waiters = [];
  }

  /** @param {number} bytes */
  #reserve(bytes) {
    this.reserved += bytes;
    return { bytes, released: false };
  }

  /**
   * @param {number} bytes
   * @param {AbortSignal | null | undefined} [signal]
   * @returns {Promise<Reservation>}
   */
  async acquire(bytes, signal) {
    if (!Number.isSafeInteger(bytes) || bytes <= 0) throw new RangeError("reservation must be positive");
    if (bytes > this.limit) throw new RangeError(`reservation of ${bytes} bytes exceeds the memory budget`);
    if (signal?.aborted) throw new Error("aborted");

    // Do not let a new request jump ahead of an older waiter when enough space is available.
    if (this.waiters.length === 0 && this.reserved + bytes <= this.limit) return this.#reserve(bytes);

    return new Promise((resolve, reject) => {
      /** @type {Waiter} */
      const waiter = {
        bytes,
        handed: false,
        resolve: (reservation) => {
          waiter.handed = true;
          signal?.removeEventListener("abort", onAbort);
          resolve(reservation);
        },
      };
      const onAbort = () => {
        if (waiter.handed) return;
        const at = this.waiters.indexOf(waiter);
        if (at !== -1) this.waiters.splice(at, 1);
        reject(new Error("aborted"));
        this.#drain();
      };
      this.waiters.push(waiter);
      signal?.addEventListener("abort", onAbort, { once: true });
    });
  }

  /** @param {Reservation} reservation */
  release(reservation) {
    if (reservation.released) return;
    reservation.released = true;
    this.reserved -= reservation.bytes;
    this.#drain();
  }

  #drain() {
    while (this.waiters.length > 0) {
      const waiter = this.waiters[0];
      if (this.reserved + waiter.bytes > this.limit) break;
      this.waiters.shift();
      const reservation = this.#reserve(waiter.bytes);
      waiter.resolve(reservation);
    }
  }
}

/** The one budget shared by all CDN downloads in this process. */
export const downloadMemory = new MemoryBudget(MAX_BUFFERED_BYTES);
