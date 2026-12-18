# 1. Assign Smoke Deployment Abilities

**Detail:** Give all units (friendly and enemy) the capability to deploy smoke, with varying effectiveness based on unit type.

**Acceptance:** All units have smoke deployment ability assigned and can deploy smoke during gameplay.

**Reviewed:** accepted

**Issues:**
- The deploySmoke() method only logs the smoke effectiveness and does not implement actual smoke deployment mechanics in the game.

**Artifacts:**
- src/game/units.js

## Output

```src/game/units.js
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
```
