/** Operator-facing failures that are not a Qoder transport error. */
export class BridgeInputError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeInputError';
  }
}

/** The machine has no `qodercli login` for the daemon to reuse. */
export class BridgeAuthError extends Error {
  constructor(message = 'qodercli is not logged in on this machine. Run `qodercli login`, then retry.') {
    super(message);
    this.name = 'BridgeAuthError';
  }
}

/** The model step exceeded the provider wall clock. The parked tool wait does not use this timer. */
export class BridgeTimeoutError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BridgeTimeoutError';
  }
}
