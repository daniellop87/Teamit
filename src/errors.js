/** Error con código HTTP asociado. Vive aparte para que los módulos puedan compartirlo sin importarse en círculo. */
export class RunError extends Error {
  constructor(message, status) {
    super(message);
    this.status = status;
  }
}
