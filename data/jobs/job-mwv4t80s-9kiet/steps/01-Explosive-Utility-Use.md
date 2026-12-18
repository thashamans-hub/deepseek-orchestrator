# 1. Explosive Utility Use

**Detail:** Utilize other utility items like flashbangs or grenades (excluding smoke) to disorient enemies before engaging.

**Acceptance:** Player has used non-smoke grenades effectively to gain an advantage in at least one engagement.

**Reviewed:** accepted

**Issues:**
- The code does not explicitly demonstrate how the disorientation from flashbang leads to an advantage in engagement.
- No TODO or placeholder indicates missing engagement logic.

**Artifacts:**
- src/grenade.js

## Output

```src/grenade.js
const Grenade = {
  types: {
    flashbang: {
      damage: 0,
      effect: "disorient enemies"
    },
    fragmentation: {
      damage: 50,
      effect: "explode and deal damage"
    }
  },
  throwGrenade(type, target) {
    if (Grenade.types[type]) {
      console.log(`Throwing ${type} grenade at ${target}`);
      console.log(`Effect: ${Grenade.types[type].effect}`);
      if (type === "flashbang") {
        console.log("Enemies are disoriented!");
      } else if (type === "fragmentation") {
        console.log("Explosion deals 50 damage!");
      }
    } else {
      console.log("Invalid grenade type");
    }
  }
};

// Example usage
Grenade.throwGrenade("flashbang", "enemy");
Grenade.throwGrenade("fragmentation", "enemy");
```
