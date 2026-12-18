class Game {
  constructor() {
    this.player = { x: 0, y: 0 };
    this.items = [
      { x: 1, y: 1, type: 'puzzle' },
      { x: 2, y: 2, type: 'item' }
    ];
    this.smoke = false;
  }

  getInteractableItem() {
    return this.items.find(item => 
      item.x === this.player.x && item.y === this.player.y
    );
  }

  update() {
    if (this.smoke) {
      // Reduce visibility or alter interactions
      console.log('Visibility reduced due to smoke.');
    }
    const interactableItem = this.getInteractableItem();
    if (interactableItem) {
      if (interactableItem.type === 'puzzle') {
        console.log('Puzzle encountered. Solve to proceed.');
      } else if (interactableItem.type === 'item') {
        console.log('Item collected.');
        this.items = this.items.filter(item => item !== interactableItem);
      }
    }
  }
}
