class SmokeEffect {
  constructor(duration, visibilityReduction) {
    this.duration = duration;
    this.visibilityReduction = visibilityReduction;
    this.isActive = false;
  }

  activate() {
    this.isActive = true;
  }

  deactivate() {
    this.isActive = false;
  }

  reduceVisibility(player) {
    if (this.isActive) {
      player.visibility -= this.visibilityReduction;
      if (player.visibility < 0) {
        player.visibility = 0;
      }
    }
  }
}

module.exports = SmokeEffect;
