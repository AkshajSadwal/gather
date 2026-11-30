function validDimensions(width, height) {
  return width > 0 && height > 0 && width <= 16384 && height <= 16384 && width * height <= 40_000_000;
}

module.exports = { validDimensions };
