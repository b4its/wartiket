/**
 * Generic finite state machine with guards + entry/exit hooks (PRD §11, §22).
 * Used by the Session Manager and the Checkout Engine.
 */

export type StateHook<TState extends string> = (from: TState, to: TState) => void;

export interface StateMachineOptions<TState extends string, TEvent extends string> {
  initial: TState;
  states: readonly TState[];
  transitions: Record<TEvent, Partial<Record<TState, TState>>>;
  /** Optional guard: return false to reject a transition. */
  guard?: (from: TState, event: TEvent, to: TState) => boolean;
  onEnter?: StateHook<TState>;
  onExit?: StateHook<TState>;
  onTransition?: StateHook<TState>;
}

export class StateMachine<TState extends string, TEvent extends string> {
  private state: TState;
  private readonly options: StateMachineOptions<TState, TEvent>;
  private history: { from: TState; to: TState; event: TEvent; at: number }[] = [];

  constructor(options: StateMachineOptions<TState, TEvent>) {
    if (!options.states.includes(options.initial)) {
      throw new Error(`Initial state ${options.initial} not in states list`);
    }
    this.options = options;
    this.state = options.initial;
  }

  get current(): TState {
    return this.state;
  }

  /** Attempt a transition. Throws on invalid/guarded transition. */
  transition(event: TEvent, log: (msg: string) => void = () => {}): TState {
    const from = this.state;
    const map = this.options.transitions[event];
    const to = map?.[from] as TState | undefined;
    if (!to) {
      throw new Error(`Invalid transition: ${from} --${event}--> ?`);
    }
    if (this.options.guard && !this.options.guard(from, event, to)) {
      throw new Error(`Transition guarded: ${from} --${event}--> ${to}`);
    }
    this.options.onExit?.(from, to);
    this.state = to;
    this.options.onEnter?.(from, to);
    this.options.onTransition?.(from, to);
    this.history.push({ from, to, event, at: Date.now() });
    log(`state: ${from} --${event}--> ${to}`);
    return to;
  }

  /** Non-throwing variant returning the resulting state. */
  tryTransition(event: TEvent): { ok: boolean; from: TState; to: TState } {
    const from = this.state;
    try {
      const to = this.transition(event);
      return { ok: true, from, to };
    } catch {
      return { ok: false, from, to: from };
    }
  }

  getHistory() {
    return [...this.history];
  }
}
