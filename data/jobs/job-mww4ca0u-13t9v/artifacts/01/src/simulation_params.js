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
