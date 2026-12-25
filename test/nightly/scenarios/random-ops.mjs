import {createIsolatedEnvironment} from '../../harness/env.mjs';
import {closeActionContext, createActionContext, explorationActions} from '../../harness/explore-actions.mjs';
import {minimizeFailure, runScenario} from '../../harness/random-ops.mjs';
import {untestedCommon} from './helpers.mjs';

// F2 nightly pass (issue #62 batch 5): 12 seeds x 40 steps over the
// exploration action pool (file-level settings/timeline/connection plus
// process-level supervisor/control/execution actions). A failing sequence is
// replayed on fresh isolated environments and shrunk to a minimal reproduction
// command; the seed + steps replay deterministically.

const SEEDS = [1, 7, 42, 2026, 99, 1618, 2718, 31415, 1234, 555, 8080, 31337];
const STEPS = 40;

export default {
  id: 'random-ops',
  title: 'Seeded random operations: 12 seeds x 40 steps over the exploration action pool (F2)',
  async run() {
    const samples = [];
    const environments = [];
    const contexts = [];
    const freshContext = async () => {
      const env = createIsolatedEnvironment(null, {prefix: 'cursor-bridge-nightly-random-'});
      const context = createActionContext({env});
      environments.push(env);
      contexts.push(context);
      return context;
    };
    try {
      for (const seed of SEEDS) {
        const actions = explorationActions();
        const result = await runScenario({seed, steps: STEPS, actions, setup: freshContext});
        if (!result.ok) {
          const minimal = await minimizeFailure(result.events, actions, {setup: freshContext});
          const reproduction = `node test/harness/random-ops.mjs --seed=${seed} --steps=${STEPS} --pool=explore`;
          throw new Error(
            `seed ${seed} failed: ${result.error}; minimal=${JSON.stringify(minimal.map(({op, opIndex, roll}) => ({op, opIndex, roll})))}; reproduction=${reproduction}`
          );
        }
        samples.push({seed, steps: result.events.length, ok: true});
      }
      return {
        status: 'pass',
        samples,
        untested: [
          ...untestedCommon,
          'The random action pool drives fake/unconnected bridge state; it does not script real engine conversations (covered by three-way/real-engine scenarios).'
        ]
      };
    } finally {
      for (const context of contexts) await closeActionContext(context).catch(() => {});
      for (const env of environments) env.cleanup();
    }
  }
};
