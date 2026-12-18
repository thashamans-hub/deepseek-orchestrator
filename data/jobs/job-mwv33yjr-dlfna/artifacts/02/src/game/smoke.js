class Smoke {
  constructor(direction, speed, density) {
    this.direction = direction;
    this.speed = speed;
    this.density = density;
    this.visibilityReduction = this.calculateVisibilityReduction();
  }

  calculateVisibilityReduction() {
    return this.density * 0.1;
  }

  applyVisibilityReduction() {
    console.log(`Visibility reduced by: ${this.visibilityReduction}`);
  }
}

module.exports = Smoke;
