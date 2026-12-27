// Copies what the extension shares with the rest of the repository into its own folder, where packaging needs it.
'use strict';
const fs = require('fs');
const path = require('path');
const here = path.join(__dirname, '..'), root = path.join(here, '..');
fs.rmSync(path.join(here, 'web'), { recursive: true, force: true });
fs.cpSync(path.join(root, 'web'), path.join(here, 'web'), { recursive: true });
fs.copyFileSync(path.join(root, 'LICENSE'), path.join(here, 'LICENSE'));
