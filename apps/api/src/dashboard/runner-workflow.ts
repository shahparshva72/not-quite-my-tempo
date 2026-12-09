import { RUNNER_DEFINITIONS } from "../application/runner-jobs.js";
import { SITE_URL } from "./components.js";

export const runnerWorkflowYaml = (origin: string = SITE_URL) => {
  const definition = RUNNER_DEFINITIONS.claude_actions;

  return definition.renderWorkflow(origin, definition);
};
