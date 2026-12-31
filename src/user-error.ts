export class UserError extends Error {
  status: number;
  constructor(message: string, status = 400, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

// Every tracker answered and none has the issue. A person may clear the request
// sent to this tracker.
export class IssueNotFound extends UserError {
  readonly clear: "linear" | "jira";

  constructor(message: string, clear: "linear" | "jira") {
    super(message, 409);
    this.clear = clear;
  }
}

export class FormFieldError extends UserError {
  readonly field: string;

  constructor(field: string, message: string, status = 400) {
    super(message, status);
    this.field = field;
  }
}
