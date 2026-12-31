// Capacitor 6 imports tar as a default export. tar 8 uses named exports.
// Keep the compatibility alias local to this CLI process until Capacitor upgrades.
const tar = require('tar')
if (!tar.default) Object.defineProperty(tar, 'default', {value: tar})
require('./node_modules/@capacitor/cli/bin/capacitor')
