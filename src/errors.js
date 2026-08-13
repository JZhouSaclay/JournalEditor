export class WorklogError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "WorklogError";
    this.code = code;
    this.details = details;
  }
}
