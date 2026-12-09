export class CharxError extends Error {
  constructor(m) {
    super(m);
    this.name = "CharxError";
  }
}
