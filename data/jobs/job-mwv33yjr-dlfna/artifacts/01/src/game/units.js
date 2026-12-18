class Unit {
  constructor(type) {
    this.type = type;
    this.smokeEffectiveness = this.getSmokeEffectiveness();
  }

  getSmokeEffectiveness() {
    switch (this.type) {
      case 'infantry':
        return 0.5;
      case 'armor':
        return 0.7;
      case 'aircraft':
        return 0.3;
      default:
        return 0.5;
    }
  }

  deploySmoke() {
    console.log(`Deploying smoke with effectiveness: ${this.smokeEffectiveness}`);
  }
}

class FriendlyUnit extends Unit {
  constructor(type) {
    super(type);
  }
}

class EnemyUnit extends Unit {
  constructor(type) {
    super(type);
  }
}
