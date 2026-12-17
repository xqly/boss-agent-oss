/** A versioned choice to implement or revise a plan, independent of runtime state. */
export interface PlanConfirmation {
  plan_id: string;
  turn_id: string | null;
  requested_at: number;
  /** The backing request's estimated deadline, when one exists. */
  expires_at?: number | null;
  preview: string;
  state: 'pending' | 'editing' | 'submitting';
  capabilities: { execute: boolean; feedback: boolean };
}

export type PlanAction = 'execute' | 'continue_planning' | 'revise';
export type PlanOutcome = 'executed' | 'revised' | 'superseded' | 'unavailable' | 'archived';
