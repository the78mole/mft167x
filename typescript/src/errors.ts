/** Error on the transport layer (timeout, port closed, I/O error). */
export class TransportError extends Error {
  override name = "TransportError";
}

/** Unexpected or implausible response from the tester. */
export class ProtocolError extends Error {
  override name = "ProtocolError";
}

/** `QWP` refused: a project with this code is already stored on the tester (status `9`). */
export class ProjectExistsError extends ProtocolError {
  override name = "ProjectExistsError";
}

/** `QWP` refused: the tester memory is full (status `8`). */
export class TesterMemoryFullError extends ProtocolError {
  override name = "TesterMemoryFullError";
}
