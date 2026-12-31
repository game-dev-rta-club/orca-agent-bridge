import { execFile } from 'node:child_process'

/** CLI errors are safe to classify. Never propagate subprocess output or argv. */
export function createCli({ executable = process.env.ORCA_CLI_COMMAND || 'orca',
  timeout = 15000, env = process.env } = {}) {
  const clean = { ...env }
  // A background worker has no agent identity. Never send as a launching agent.
  for (const key of Object.keys(clean)) {
    if (/^ORCA_(ENVIRONMENT|PAIRING_CODE|REMOTE_PAIRING|TERMINAL_HANDLE|AGENT_.*|STRUCTURED_SESSION|BOT_.*)$/.test(key)) {
      delete clean[key]
    }
  }
  return (args, signal) => new Promise((resolve, reject) => {
    signal?.throwIfAborted()
    const fail = (code, requestId) => reject(Object.assign(new Error('Orca CLI failed'), {
      code, ...(typeof requestId === 'string' && /^[\w.-]{1,128}$/.test(requestId) && { requestId })
    }))
    const child = execFile(executable, [...args, '--json'],
      { env: clean, shell: false, timeout, signal, maxBuffer: 4 * 1024 * 1024 },
      (error, stdout) => {
        if (error?.code === 'ENOENT' || error?.code === 'EACCES') return fail('cli_unavailable')
        try {
          const data = JSON.parse(stdout)
          if (!error && data.ok === true && data.result) return resolve(data.result)
          if (data.ok === false && typeof data.error?.code === 'string') {
            return fail(data.error.code, data.error.data?.orchestrationRequestId)
          }
        } catch { /* ambiguous subprocess failure */ }
        fail('unconfirmed')
      })
    child.stdin.end()
  })
}
