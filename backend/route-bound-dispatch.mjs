import { consumeDispatch } from './dispatch-binding.mjs';

// Internal entry point for a trusted per-project transport. The global
// caller cannot choose its root, tool name or destination transport.
export function routeBoundDispatch(config, request, callProjectTool) {
  if (typeof callProjectTool !== 'function') throw new TypeError('Project transport required');
  const {root, args} = consumeDispatch(config, request);
  return callProjectTool(root, {name:'team_run', arguments:args});
}
