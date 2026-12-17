/**
 * What every Connector is, from the composer's point of view.
 *
 * The CLI wires a Node together (ADR-0001) and must be able to start, stop and
 * diagnose a Connector without knowing which IM platform it drives. That is the
 * whole of the contract: a lifecycle and a self-check. Everything platform-specific
 * — rendering, buttons, the poll or the socket, the rate budget — stays inside the
 * implementation, exactly as it does for Telegram.
 */
export interface Connector {
  start(): Promise<void>;
  stop(): Promise<void>;
  /** Used by `boss doctor`, which must not need to know any platform detail. */
  diagnose(): Promise<ConnectorDiagnosis>;
}

export interface ConnectorDiagnosis {
  ok: boolean;
  /** The bot/app as the platform reports it, or null when it could not be reached. */
  identity: string | null;
  /** The pinned Operator identity, or null when none is configured yet. */
  operator: string | null;
  problems: string[];
}
