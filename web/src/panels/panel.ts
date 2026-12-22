import type { TwinBackend } from '../twin/backend.ts';

/**
 * A self-contained instrument. mount() renders into host and returns a
 * disposer that removes listeners, timers and DOM. Panels use the custom
 * properties in styles/tokens.css and never style anything outside host.
 */
export interface Panel {
  readonly id: string;
  readonly title: string;
  mount(host: HTMLElement, twin: TwinBackend): () => void;
}
