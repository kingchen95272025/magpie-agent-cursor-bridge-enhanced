import {basicActions, minimizeFailure, runScenario} from '../../harness/random-ops.mjs';
import {createIsolatedEnvironment} from '../../harness/env.mjs';
import {assert, untestedCommon} from './helpers.mjs';

// F2 nightly pass: fixed and rotating seeds run the isolated action pool,
// replay deterministically and shrink a failing sequence into a minimal
// reproduction command.
export default {
  id: 'random-ops',
  title: 'Seeded random operations replay and shrink (F2)',
  async run() {
    const seeds = [1, 7, 42, 2026];
    const steps = 60;
    const samples = [];
    const created = [];
    try {
      for (const seed of seeds) {
        const env = createIsolatedEnvironment(null, {prefix: 'cursor-bridge-nightly-random-'});
        created.push(env);
        const actions = basicActions();
        const result = await runScenario({seed, steps, actions, setup: async () => ({env})});
        if (!result.ok) {
          const minimal = await minimizeFailure(result.events, actions, {
            setup: async () => {
              const fresh = createIsolatedEnvironment(null, {prefix: 'cursor-bridge-nightly-random-min-'});
              created.push(fresh);
              return {env: fresh};
            }
          });
          const reproduction = `node test/harness/random-ops.mjs --seed=${seed} --steps=${steps}`;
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
          'The random action pool covers settings, timeline and connection files; supervisor and execution-service actions remain F2 exploration breadth.'
        ]
      };
    } finally {
      for (const env of created) env.cleanup();
    }
  }
};
