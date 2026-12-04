const ownerTools = new Set(['plugin_manager', 'plugin_market', 'cordis_inspect_list', 'cordis_inspect_query'])
const ownerRequired = 'This action requires the owner chat. Return the requested action and verification target to the owner.'

export function createComputerUsePolicy(agents, sandboxPolicy) {
  let patchedProviderCount = 0
  const isRoot = agent => Boolean(agent && agents.get(agent.id) === agent
    && agent.session?.header?.origin !== 'subagent' && agents.roots().includes(agent))

  function ownerFor(worker) {
    if (!worker || agents.get(worker.id) !== worker || worker.session?.header?.origin !== 'subagent') return
    const owner = agents.roots().find(candidate => isRoot(candidate) && agents.isOwnedBy(worker.id, candidate))
    if (!owner) return
    const mode = sandboxPolicy.resolve({ session: worker.session }).mode
    if (mode === 'workspace-write' || mode === 'danger-full-access') return owner
  }

  return {
    ownerFor,
    attachProvider() {
      patchedProviderCount++
      return () => { patchedProviderCount-- }
    },
    refuse(exec) {
      if (ownerTools.has(exec.name)) return isRoot(exec.agent) ? undefined : ownerRequired
      if (exec.name !== 'cua' || isRoot(exec.agent)) return undefined
      return patchedProviderCount && ownerFor(exec.agent) ? undefined : ownerRequired
    },
  }
}
