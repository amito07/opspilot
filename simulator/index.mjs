// The incidents that can be loaded into a running stack. What caused each of them is not written here but in
// apps/ai-engine/evaluation/expected.json, and nothing in a scenario may give it away.
import inc001 from './scenarios/inc-001.mjs'

export { PERIOD_MINUTES } from './timeline.mjs'

export const SCENARIOS = [inc001]
