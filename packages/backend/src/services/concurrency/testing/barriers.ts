/**
 * Deterministic interleaving gates for concurrency tests (design §7).
 *
 * A gate blocks an operation at a named injection point until the test calls
 * `release()`. `waitArrival()` resolves when the operation has reached the
 * point, so tests assert real interleavings instead of relying on sleep.
 */

export interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(err: unknown): void;
}

export function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

export class Gate {
  private arrived = false;
  private released = false;
  private readonly arrivalWaiters: Array<() => void> = [];
  private readonly releaseWaiters: Array<() => void> = [];
  private arrivalCount = 0;

  constructor(readonly name: string) {}

  /** Called by the code under test; waits until the test releases the gate. */
  async pause(): Promise<void> {
    this.arrived = true;
    this.arrivalCount++;
    for (const w of this.arrivalWaiters.splice(0)) w();
    if (this.released) return;
    await new Promise<void>((resolve) => this.releaseWaiters.push(resolve));
  }

  /** Resolve once at least one caller reached `pause()`. */
  async waitArrival(timeoutMs = 5000): Promise<void> {
    if (this.arrived) return;
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`gate "${this.name}" not reached within ${timeoutMs}ms`));
      }, timeoutMs);
      this.arrivalWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** Allow all current/future pauses to pass. */
  release(): void {
    this.released = true;
    for (const w of this.releaseWaiters.splice(0)) w();
  }

  releaseOne(): void {
    const w = this.releaseWaiters.shift();
    if (w) w();
  }

  get arrivals(): number {
    return this.arrivalCount;
  }
}

export class BarrierHub {
  private readonly gates = new Map<string, Gate>();

  gate(name: string): Gate {
    let gate = this.gates.get(name);
    if (!gate) {
      gate = new Gate(name);
      this.gates.set(name, gate);
    }
    return gate;
  }

  releaseAll(): void {
    for (const gate of this.gates.values()) gate.release();
  }
}
