export class UserError extends Error {
  status: number;
  constructor(message: string, status = 400, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
  }
}

export class FormFieldError extends UserError {
  readonly field: string;

  constructor(field: string, message: string, status = 400) {
    super(message, status);
    this.field = field;
  }
}
