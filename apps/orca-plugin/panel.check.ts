import { defineCheck } from 'orca/testing'
import type { Snapshot } from './panel'

const local: Snapshot = {
  manager: false,
  health: { mode: 'Local', lastSuccess: '', warnings: [] }
}
export const manager: Snapshot = {
  ...local, manager: true,
  health: { mode: 'Monitoring', lastSuccess: '2026-12-23T03:12:42.000Z', warnings: [] },
  config: {
    inboxEnabled:true, collectionEnabled:true,
    version: 'demo', account: 'reader', human: 'alice', include: ['sample/private-sandbox'], exclude: [],
    intervalSeconds: 20, reactOnReceipt: false, notifyAgent: true, notifyAgentSince: '2026-12-23T01:02:03.400Z',
    quietMinutes: 30, staleMinutes: 1440,
    bots: [{ id: 'bot:11111111-1111-4111-8111-111111111111', name: 'PR-review', paused: false },
      { id: 'bot:22222222-2222-4222-8222-222222222222', name: 'SkillFeedback', paused: false }],
    inboxes: [{ human: 'alice', mode: 'direct', bot: 'bot:11111111-1111-4111-8111-111111111111' }],
    rules: [{ id: 'feedback', contains: '[skill-feedback]', bot: 'bot:22222222-2222-4222-8222-222222222222',
      scope: ['repo:sample/private-sandbox'], enabledAt: '2026-12-23T02:03:04.000Z' }], invalid: []
  }
}

const longName = 'Development team pull request and feedback coordinator'
export const multiple: Snapshot = {
  ...manager,
  config: {
    ...manager.config!, exclude: ['sample/excluded'],
    bots: [...manager.config!.bots!,
      { id: 'bot:33333333-3333-4333-8333-333333333333', name: longName, paused: false },
      { id: 'bot:44444444-4444-4444-8444-444444444444', name: 'Intake', paused: true }],
    inboxes: [...manager.config!.inboxes!, { human: 'bob', bot: '@Intake' }],
    rules: [...manager.config!.rules, { id: 'review', notificationName: longName, types: ['merge'],
      bot: '@' + longName, authors: ['dev'], repos: ['sample/private-sandbox'] }]
  }
}

export default defineCheck({
  fresh: { requests: { 'bridge.read': () => local, 'skill.manage': () => ({ claude: 'absent', codex: 'absent' }) } },
  defaults: { requests: { 'bridge.read': () => ({...manager, config: {...manager.config!, include:null,
    inboxes:[],rules:[],notifyAgent:false,inboxEnabled:false,collectionEnabled:false,notifyAgentSince:null,staleMinutes:0}}),
    'skill.manage': () => ({ claude:'absent', codex:'absent' }) } },
  setup: { requests: { 'bridge.read': () => ({...manager,config:{...manager.config!,inboxes:[],rules:[]}}),
    'skill.manage': () => ({ claude:'absent', codex:'absent' }) } },
  installed: { requests: { 'bridge.read': () => manager, 'skill.manage': () => ({ claude: 'installed', codex: 'installed' }) } },
  multiple: { requests: { 'bridge.read': () => multiple, 'skill.manage': () => ({ claude: 'older', codex: 'absent' }) } },
  conflict: { requests: { 'bridge.read': () => ({ ...manager, config: { ...manager.config!, bots: [] },
    health: { ...manager.health, mode: 'Needs attention', warnings: ['PR bot destination not verified'] } }),
    'skill.manage': () => ({ claude: 'protected', codex: 'installed' }) } },
  unavailable: { requests: { 'bridge.read': () => ({ ...local, error: 'config' }),
    'skill.manage': () => ({ claude: 'error', codex: 'older' }) } },
})
