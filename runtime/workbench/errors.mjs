// Error codes are part of the API contract. Map them to HTTP and MCP responses at the edge.
export class SageError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function fail(code) {
  throw new SageError(code);
}
