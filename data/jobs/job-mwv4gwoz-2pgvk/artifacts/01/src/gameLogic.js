const player = {
  health: 100,
  maxHealth: 100,
  healthRegenerationRate: 5,
  weapons: {
    pistol: 10,
    rifle: 20,
    shotgun: 30,
    explosive: 50,
    heavyArmor: 40
  }
};

function updatePlayerHealth() {
  if (player.health < player.maxHealth) {
    player.health += player.healthRegenerationRate;
    if (player.health > player.maxHealth) {
      player.health = player.maxHealth;
    }
  }
}

function applyDamage(player, damage) {
  player.health -= damage;
  if (player.health <= 0) {
    player.health = 0;
  }
}

// Disable critical weapons
function disableCriticalWeapons(player) {
  delete player.weapons.explosive;
  delete player.weapons.heavyArmor;
}

// Example usage
disableCriticalWeapons(player);
updatePlayerHealth();
applyDamage(player, 15);
console.log(player.health); // Should be 85
