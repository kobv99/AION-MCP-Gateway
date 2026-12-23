import type { AgentState } from '@aion/ipc-contracts';
import type { ReactElement } from 'react';

/** Dashboard reports idle for a connected agent that is ready for new work. */
export function AgentPrism(props: { readonly state: AgentState }): ReactElement {
  return <div className={`agent-prism ${props.state}`} data-testid="agent-state" aria-hidden="true">
    <img className="agent-prism-art" src="./logo-192.png" alt="" />
  </div>;
}
