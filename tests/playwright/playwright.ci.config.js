const config = require("./playwright.config");

module.exports = {
  ...config,
  testIgnore: '**/session-navigation.spec.js',
  webServer: undefined
};
