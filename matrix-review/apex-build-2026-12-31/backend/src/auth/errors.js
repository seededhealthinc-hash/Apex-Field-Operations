/** Typed, client-safe errors for the local Apex auth/domain/server slice. */
export class ApexError extends Error {
  constructor(code, message, { status = 400, issues = undefined } = {}) {
    super(message);
    this.name = 'ApexError';
    this.code = code;
    this.status = status;
    if (issues !== undefined) this.issues = issues;
  }
}

export const apexError = (code, message, options) =>
  new ApexError(code, message, options);
