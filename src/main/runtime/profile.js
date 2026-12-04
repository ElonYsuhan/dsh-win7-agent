'use strict'

// Application composition only. Cordis owns plugin activation and lifecycle.
const { foundation } = require('./plugins/foundation')
function defaultProfile(options) {
  const plugins = [
    ...foundation(options),
    require('./plugins/secret-protection'),
    require('./plugins/licensing'),
    require('./plugins/skill-library'),
    require('./plugins/model'),
    require('./plugins/telemetry'),
    require('./plugins/plans'),
    require('./plugins/generative-ui'),
    require('./plugins/preview-share'),
    require('./plugins/mcp'),
    require('./plugins/extensions'),
    require('./plugins/knowledge'),
    require('./plugins/knowledge-tools'),
    require('./plugins/sessions'),
    require('./plugins/memory-store'),
    require('./plugins/memory'),
    require('./plugins/agent-loop'),
    require('./plugins/agents'),
    require('./plugins/tasks'),
    require('./plugins/workflow-agent'),
    require('./plugins/workflow-connectors'),
    require('./plugins/workflow-nodes'),
    require('./plugins/workflow-python'),
    require('./plugins/workflow-designer'),
    require('./plugins/workflows'),
    require('./plugins/capability'),
    require('./plugins/adaptive'),
    require('./plugins/workflow-tools')
  ]
  if (options && options.enableAgentService) plugins.push(require('./plugins/agent-service'))
  if (options && options.serviceRepository) plugins.push(require('./plugins/host-connector'))
  return plugins
}
module.exports = { defaultProfile }
