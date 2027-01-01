// Fixture for test/helpers/api-surface.test.ts: a small module with documented and undocumented exports.

/** Documented. */
export function documented(): number {
  return 1;
}

export function undocumented(): number {
  return 2;
}

/** Documented constant. */
export const LIMIT = 3;

/** Documented interface with one undocumented method. */
export interface Thing {
  /** Documented method. */
  read(): string;
  write(value: string): void;
  /** Properties need no comment. */
  readonly size: number;
}

/** Documented class. */
export class Box implements Thing {
  readonly size = 0;
  #secret = '';

  constructor() {}

  /** Reads the box. */
  read(): string {
    return this.#secret;
  }

  /** Writes the box. */
  write(value: string): void {
    this.#secret = value;
  }

  shake(): void {}

  /** Documented getter. */
  get label(): string {
    return 'box';
  }

  get weight(): number {
    return 0;
  }

  private hidden(): void {}
}

/** A type and a value with the same name. */
export type Pair = readonly [number, number];
/** The value side of {@link Pair}. */
export const Pair = { of: (a: number, b: number): Pair => [a, b] };

export * as inner from './inner.ts';
/** A namespace whose module is not an entry point. */
export * as stray from './stray.ts';
