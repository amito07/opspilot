// The incidents that can be loaded into a running stack. What caused each of them is not written here but in
// apps/ai-engine/evaluation/expected.json, and nothing in a scenario may give it away.
import inc001 from './scenarios/inc-001.mjs'
import inc002 from './scenarios/inc-002.mjs'
import inc003 from './scenarios/inc-003.mjs'
import inc004 from './scenarios/inc-004.mjs'
import inc005 from './scenarios/inc-005.mjs'
import inc006 from './scenarios/inc-006.mjs'
import inc007 from './scenarios/inc-007.mjs'

export { PERIOD_MINUTES } from './timeline.mjs'

export const SCENARIOS = [inc001, inc002, inc003, inc004, inc005, inc006, inc007]
