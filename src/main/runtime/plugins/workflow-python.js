'use strict'

const { createPythonRuntime } = require('../../workflows/python-runtime')

module.exports = { name: 'core/workflow-python', inject: ['agentConfig', 'workflowNodes'], apply(ctx) {
  const runtime = createPythonRuntime(ctx.agentConfig.workflowPython)
  const unregister = ctx.workflowNodes.register({ type: 'python', name: 'Python 脚本', version: '1',
    description: '运行产品配置授权的离线 Python 脚本，可使用当前用户的文件、网络和进程能力。' },
  request => runtime.execute(request))
  ctx.provide('workflowPython', runtime)
  ctx.effect(() => async () => { await unregister(); await runtime.close() })
} }
