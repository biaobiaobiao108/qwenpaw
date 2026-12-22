// Port of runtime/phases.py.
export const Phase = {
  PreDispatch: "pre_dispatch",
  PostDispatch: "post_dispatch",
  PreAgentBuild: "pre_agent_build",
  PostAgentBuild: "post_agent_build",
  PreExecute: "pre_execute",
  PostResponse: "post_response",
  OnError: "on_error",
  Finally: "finally",
} as const;
export type Phase = (typeof Phase)[keyof typeof Phase];
