const MapControl = {
  keyAreas: ["northSpawn", "southSpawn", "eastSpawn", "westSpawn"],
  secureArea(area) {
    if (this.keyAreas.includes(area)) {
      console.log(`Securing ${area} key area`);
      console.log("Control secured!");
    } else {
      console.log("Invalid key area");
    }
  }
};

// Example usage
MapControl.secureArea("northSpawn");
MapControl.secureArea("southSpawn");
