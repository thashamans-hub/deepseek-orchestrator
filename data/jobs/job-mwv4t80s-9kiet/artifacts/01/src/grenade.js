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
