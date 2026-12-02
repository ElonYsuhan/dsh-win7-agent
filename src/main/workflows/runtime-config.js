'use strict'

const fs = require('fs')
const path = require('path')
const Schema = require('../contracts/workflow-schema')
const keys = ['workflowConnectors', 'workflowCredentials', 'workflowPython']

// Read once at product startup. Workflow/model input never controls this file path.
function load(options) {
  let saved = {}
  if (options.settings && options.settings.file) {
    const file = path.join(path.dirname(options.settings.file), 'workflow-runtime.json')
    if (fs.existsSync(file)) {
      if (fs.statSync(file).size > 1024 * 1024) throw Error('WORKFLOW_RUNTIME_CONFIG_LIMIT')
      saved = JSON.parse(fs.readFileSync(file, 'utf8'))
      Schema.boundedData(saved, { characters: 1024 * 1024 })
      if (saved.version !== 1 || Object.keys(saved).some(key => !['version', ...keys].includes(key)))
        throw Error('WORKFLOW_RUNTIME_CONFIG_INVALID')
    }
  }
  return { ...options, ...Object.fromEntries(keys.filter(key =>
    options[key] !== undefined || saved[key] !== undefined).map(key =>
    [key, options[key] === undefined ? saved[key] : options[key]])) }
}
module.exports = { load }
