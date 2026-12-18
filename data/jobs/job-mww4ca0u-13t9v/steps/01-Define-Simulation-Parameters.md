# 1. Define Simulation Parameters

**Detail:** Create a data structure in code to store the initial state, rules, and variables for Round 42.

**Acceptance:** The parameters are defined and saved in a file, verifiable by checking the file content.

**Reviewed:** accepted

**Artifacts:**
- src/simulation_params.js

## Output

```src/simulation_params.js
const simulationParams = {
  round: 42,
  initial_state: {
    players: 10,
    resources: 100,
    time: 60
  },
  rules: {
    player_turn_order: "random",
    resource_distribution: "even",
    time_limit: true
  },
  variables: {
    score: 0,
    round_time: 0
  }
};

module.exports = simulationParams;
```
