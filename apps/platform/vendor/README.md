# QuickJS WASM

`quickjs.wasm` is copied without modification from
`@jitl/quickjs-wasmfile-release-sync@0.32.0/dist/emscripten-module.wasm`.
Its license is included as `quickjs.LICENSE`.

The explicit `.wasm` source import allows the Cloudflare Vite plugin to recognize
and package it as a precompiled module. A bare package export ending in `/wasm`
does not match that plugin's non-JavaScript module import filter.

When upgrading the pinned QuickJS packages, update this matching binary too.
