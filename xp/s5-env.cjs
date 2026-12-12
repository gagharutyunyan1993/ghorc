'use strict';
// Stage 5 stand-in for claude.exe: prints the names (never the values) of its environment.
console.log(JSON.stringify(Object.keys(process.env).sort()));
