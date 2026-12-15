export class SameOperationRetryWindowExpiredError extends Error {
  constructor() {
    super('The same-operation retry window expired before the request was sent.');
    this.name = 'SameOperationRetryWindowExpiredError';
  }
}
